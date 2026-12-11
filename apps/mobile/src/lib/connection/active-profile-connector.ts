import { z } from "zod";
import { describeError } from "../describe-error";
import {
  DeviceAccessRevokedError,
  type DirectDeviceAuth,
} from "../device-auth";
import type {
  DirectServerP2P,
  DirectServerProfile,
  ServerProfile,
} from "../profiles/profile";
import { refetchQueriesRejectedBeforeSession } from "../query/session-invalidation";
import type { AppStateLike } from "../realtime/app-state";
import type {
  ProfileClient,
  ProfileClientRegistry,
} from "../sdk/client-registry";
import { connectProfileClient } from "../sdk/connect-profile-client";
import { bindSessionToAppState } from "../session/app-state";
import {
  clearLoopbackAdmissionCookie,
  installDeviceBrowserCookie,
  installLoopbackAdmissionCookie,
  type CookieStoreLike,
} from "../session/cookie-store";
import { P2P_LOOPBACK_TOKEN_COOKIE } from "../p2p/bridge-types";
import { p2pPeerCookiePrefix } from "../p2p/deterministic-port";
import type {
  SessionScheduler,
  SessionState,
} from "../session/session-scheduler";

export interface ActiveProfileConnection {
  profile: ServerProfile;
  client: ProfileClient;
  session: SessionState;
}

export interface ActiveProfileConnector {
  activate(profile: ServerProfile | null): void;
  getSnapshot(): ActiveProfileConnection | null;
  renewBrowserSession(): Promise<boolean>;
  subscribe(listener: () => void): () => void;
}

export interface P2PTunnelEndpoint {
  tunnelId?: number;
  localPort: number;
  localBaseUrl: string;
  loopbackToken?: string;
}

export interface P2PTunnelClosedNotification {
  serverPublicKey: string;
  tunnelId?: number;
  reason?: string;
  fatal?: boolean;
}

export interface CreateActiveProfileConnectorDeps {
  registry: ProfileClientRegistry;
  appState: AppStateLike;
  cookieStore: CookieStoreLike;
  createSessionScheduler: () => SessionScheduler;
  deviceAuthFor: (profile: ServerProfile) => Promise<DirectDeviceAuth | null>;
  ensureP2PTunnel?: (
    profile: DirectServerProfile & { p2p: DirectServerP2P },
  ) => Promise<P2PTunnelEndpoint>;
  releaseP2PTunnel?: (
    profile: DirectServerProfile & { p2p: DirectServerP2P },
    tunnelId?: number,
  ) => void;
  subscribeP2PTunnelClosed?: (
    listener: (event: P2PTunnelClosedNotification) => void,
  ) => () => void;
  onP2PTunnelUrlChanged?: (
    profileId: string,
    serverUrl: string,
    localPort: number,
  ) => void;
  now?: () => number;
}

const IDLE_SESSION: SessionState = { status: "idle" };

export const CONNECT_FAILURE_VERIFY_INTERVAL_MS = 30_000;
export const AUTH_FAILURE_VERIFY_DEBOUNCE_MS = 2000;
export const AUTH_FAILURE_REFETCH_DELAY_MS = 250;
export const AUTH_FAILURE_MAX_REMINTS = 3;
export const AUTH_FAILURE_STREAK_WINDOW_MS = 60_000;
export const AUTH_FAILURE_BREAKER_COOLDOWN_MS = 60_000;
export const DIRECT_ACCESS_REVOKED_DETAIL =
  "This bb no longer accepts this phone’s sign-in. Sign in again with a new code.";
export const DEVICE_BROWSER_SESSION_REFRESH_MS = 45 * 60_000;
export const DEVICE_BROWSER_SESSION_MIN_REMAINING_MS = 15 * 60_000;
export const DEVICE_BROWSER_SESSION_RETRY_MS = 30_000;
const accessSessionSchema = z.object({ authenticated: z.boolean() });
const AUTH_FAILURE_BREAKER_DETAIL =
  "The session was minted but the server keeps rejecting it; check the device clock or pair again";

function connectionIdentity(profile: ServerProfile): string {
  return profile.mode === "connect"
    ? `${profile.id}\0${profile.serverUrl}\0${profile.credential}`
    : `${profile.id}\0${profile.serverUrl}\0${profile.access?.credentialId ?? ""}\0${profile.p2p?.serverPublicKey ?? ""}\0${profile.p2p?.localPort ?? ""}`;
}

async function directAccessAccepted(client: ProfileClient): Promise<boolean> {
  try {
    const response = await client.fetch(
      `${client.serverUrl.replace(/\/+$/u, "")}/api/v1/access/session`,
    );
    if (response.status === 401) return false;
    if (!response.ok) return true;
    const parsed = accessSessionSchema.safeParse(await response.json());
    return !parsed.success || parsed.data.authenticated;
  } catch {
    return true;
  }
}

export function createActiveProfileConnector(
  deps: CreateActiveProfileConnectorDeps,
): ActiveProfileConnector {
  const listeners = new Set<() => void>();
  let snapshot: ActiveProfileConnection | null = null;
  let identity: string | null = null;
  let teardown: (() => void) | null = null;
  let renewCurrent: (() => Promise<boolean>) | null = null;
  let cookieChain: Promise<void> = Promise.resolve();

  function queueCookieOp(task: () => Promise<void>): Promise<void> {
    const next = cookieChain.then(task, task);
    cookieChain = next.catch(() => {});
    return next;
  }

  function setSnapshot(next: ActiveProfileConnection | null): void {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function teardownCurrent(): void {
    const current = teardown;
    teardown = null;
    identity = null;
    current?.();
  }

  function activateDirect(
    profile: DirectServerProfile,
    client: ProfileClient,
  ): void {
    if (profile.access === null) {
      const disconnectRealtime = connectProfileClient(client, deps.appState);
      teardown = disconnectRealtime;
      setSnapshot({ profile, client, session: IDLE_SESSION });
      return;
    }
    activateSignedInDirect(profile, client);
  }

  function activateP2PDirect(
    profile: DirectServerProfile & { p2p: DirectServerP2P },
    initialClient: ProfileClient,
  ): void {
    const now = deps.now ?? Date.now;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let attemptCounter = 0;
    let ownedTunnelId: number | null = null;
    let innerTeardown: (() => void) | null = null;
    let currentServerUrl = profile.serverUrl;

    const clearRetry = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const cleanupP2P = (): void => {
      disposed = true;
      attemptCounter += 1;
      renewCurrent = null;
      clearRetry();
      appStateSubscription.remove();
      unsubscribeTunnelClosed?.();
      innerTeardown?.();
      innerTeardown = null;
      if (ownedTunnelId !== null) {
        const tid = ownedTunnelId;
        ownedTunnelId = null;
        deps.releaseP2PTunnel?.(profile, tid);
      } else if (inFlight) {
        deps.releaseP2PTunnel?.(profile, undefined);
      }
      const urlToClear = currentServerUrl;
      void queueCookieOp(() =>
        clearLoopbackAdmissionCookie(
          deps.cookieStore,
          urlToClear,
          P2P_LOOPBACK_TOKEN_COOKIE,
        ),
      );
    };

    const startTunnel = async (): Promise<boolean> => {
      if (disposed || inFlight) return false;
      clearRetry();
      const ensureP2PTunnel = deps.ensureP2PTunnel;
      if (!ensureP2PTunnel) {
        setSnapshot({
          profile,
          client: initialClient,
          session: {
            status: "error",
            detail: "Holepunch P2P transport is unavailable on this device.",
            retryAt: now() + DEVICE_BROWSER_SESSION_RETRY_MS,
          },
        });
        return false;
      }
      inFlight = true;
      attemptCounter += 1;
      const attempt = attemptCounter;
      setSnapshot({
        profile,
        client: initialClient,
        session: { status: "authenticating" },
      });
      try {
        const endpoint = await ensureP2PTunnel(profile);
        if (disposed || attempt !== attemptCounter) {
          if (endpoint.tunnelId !== undefined) {
            deps.releaseP2PTunnel?.(profile, endpoint.tunnelId);
          }
          return false;
        }
        ownedTunnelId = endpoint.tunnelId ?? null;
        currentServerUrl = endpoint.localBaseUrl;
        if (
          typeof endpoint.loopbackToken === "string" &&
          endpoint.loopbackToken.length > 0
        ) {
          const tokenToInstall = endpoint.loopbackToken;
          await queueCookieOp(() =>
            installLoopbackAdmissionCookie(
              deps.cookieStore,
              endpoint.localBaseUrl,
              P2P_LOOPBACK_TOKEN_COOKIE,
              tokenToInstall,
            ),
          );
          if (disposed || attempt !== attemptCounter) {
            if (ownedTunnelId !== null) {
              const tid = ownedTunnelId;
              ownedTunnelId = null;
              deps.releaseP2PTunnel?.(profile, tid);
            }
            return false;
          }
        }
        const effectiveProfile: DirectServerProfile & { p2p: DirectServerP2P } =
          endpoint.localBaseUrl === profile.serverUrl &&
          profile.p2p.localPort === endpoint.localPort
            ? profile
            : {
                ...profile,
                serverUrl: endpoint.localBaseUrl,
                p2p: {
                  ...profile.p2p,
                  localPort: endpoint.localPort,
                },
              };
        if (effectiveProfile !== profile) {
          identity = connectionIdentity(effectiveProfile);
          deps.onP2PTunnelUrlChanged?.(
            profile.id,
            effectiveProfile.serverUrl,
            endpoint.localPort,
          );
        }
        const effectiveClient =
          effectiveProfile.serverUrl === initialClient.serverUrl
            ? initialClient
            : deps.registry.getClientForProfile(effectiveProfile);
        activateDirect(effectiveProfile, effectiveClient);
        innerTeardown = teardown;
        teardown = cleanupP2P;
        return true;
      } catch (error) {
        if (disposed || attempt !== attemptCounter) return false;
        const retryAt = now() + DEVICE_BROWSER_SESSION_RETRY_MS;
        setSnapshot({
          profile,
          client: initialClient,
          session: {
            status: "error",
            detail: `Could not open P2P tunnel: ${describeError(error)}`,
            retryAt,
          },
        });
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void startTunnel();
        }, DEVICE_BROWSER_SESSION_RETRY_MS);
        return false;
      } finally {
        if (attempt === attemptCounter) {
          inFlight = false;
        }
      }
    };

    const unsubscribeTunnelClosed = deps.subscribeP2PTunnelClosed?.((event) => {
      if (disposed) return;
      if (event.serverPublicKey !== profile.p2p.serverPublicKey) return;
      if (
        event.tunnelId !== undefined &&
        ownedTunnelId !== null &&
        event.tunnelId !== ownedTunnelId
      ) {
        return;
      }
      if (innerTeardown === null && ownedTunnelId === null && inFlight) {
        return;
      }
      ownedTunnelId = null;
      innerTeardown?.();
      innerTeardown = null;
      renewCurrent = () => startTunnel();
      setSnapshot({
        profile,
        client: initialClient,
        session: { status: "authenticating" },
      });
      void startTunnel();
    });

    const appStateSubscription = deps.appState.addEventListener(
      "change",
      (state) => {
        if (state === "active" && !disposed && innerTeardown === null) {
          void startTunnel();
        }
      },
    );

    renewCurrent = () => startTunnel();
    teardown = cleanupP2P;

    void startTunnel();
  }

  function activateSignedInDirect(
    profile: DirectServerProfile,
    client: ProfileClient,
  ): void {
    const now = deps.now ?? Date.now;
    let disposed = false;
    let checking = false;
    let disconnectRealtime: (() => void) | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let sessionExpiresAt = 0;
    let unsubscribeRevoked: (() => void) | null = null;
    const publishSession = (session: SessionState): void => {
      if (disposed || snapshot?.client !== client) return;
      setSnapshot({ ...snapshot, session });
    };
    const clearRefresh = (): void => {
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = null;
    };
    const signedOut = (): void => {
      clearRefresh();
      disconnectRealtime?.();
      disconnectRealtime = null;
      publishSession({
        status: "auth-required",
        detail: DIRECT_ACCESS_REVOKED_DETAIL,
      });
    };
    const scheduleRefresh = (delayMs: number): void => {
      clearRefresh();
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshBrowserSession(auth);
      }, delayMs);
    };
    let auth: DirectDeviceAuth | null = null;
    const refreshBrowserSession = async (
      current: DirectDeviceAuth | null,
    ): Promise<void> => {
      if (disposed || current === null) return;
      try {
        const session = await current.mintBrowserSession();
        const cookiePrefix =
          profile.p2p !== undefined
            ? p2pPeerCookiePrefix(profile.p2p.serverPublicKey)
            : "";
        await queueCookieOp(() =>
          installDeviceBrowserCookie(
            deps.cookieStore,
            profile.serverUrl,
            session,
            cookiePrefix,
          ),
        );
        if (disposed) return;
        sessionExpiresAt = session.expiresAt;
        scheduleRefresh(
          Math.min(
            DEVICE_BROWSER_SESSION_REFRESH_MS,
            Math.max(
              DEVICE_BROWSER_SESSION_RETRY_MS,
              session.expiresAt -
                now() -
                DEVICE_BROWSER_SESSION_MIN_REMAINING_MS,
            ),
          ),
        );
        if (disconnectRealtime === null) {
          disconnectRealtime = connectProfileClient(client, deps.appState);
          publishSession(IDLE_SESSION);
        }
      } catch (error) {
        if (disposed) return;
        if (error instanceof DeviceAccessRevokedError) {
          signedOut();
          return;
        }
        scheduleRefresh(DEVICE_BROWSER_SESSION_RETRY_MS);
        if (disconnectRealtime === null) {
          publishSession({
            status: "error",
            detail: `Could not start this phone’s session: ${describeError(error)}`,
            retryAt: now() + DEVICE_BROWSER_SESSION_RETRY_MS,
          });
        }
      }
    };
    const appStateSubscription = deps.appState.addEventListener(
      "change",
      (state) => {
        if (
          state === "active" &&
          sessionExpiresAt - now() < DEVICE_BROWSER_SESSION_MIN_REMAINING_MS
        ) {
          void refreshBrowserSession(auth);
        }
      },
    );
    const unsubscribeAuthFailure = client.onAuthFailure((failure) => {
      if (checking || disposed) return;
      if (failure.source === "fetch" && failure.status !== 401) return;
      checking = true;
      void directAccessAccepted(client)
        .then((accepted) => {
          if (accepted || disposed) return;
          signedOut();
        })
        .finally(() => {
          checking = false;
        });
    });
    renewCurrent = async () => {
      const before = sessionExpiresAt;
      await refreshBrowserSession(auth);
      return !disposed && sessionExpiresAt > before && sessionExpiresAt > now();
    };
    teardown = () => {
      disposed = true;
      renewCurrent = null;
      clearRefresh();
      appStateSubscription.remove();
      unsubscribeAuthFailure();
      unsubscribeRevoked?.();
      disconnectRealtime?.();
      disconnectRealtime = null;
    };
    setSnapshot({ profile, client, session: { status: "authenticating" } });
    deps.deviceAuthFor(profile).then(
      (resolved) => {
        if (disposed) return;
        if (resolved === null) {
          signedOut();
          return;
        }
        auth = resolved;
        unsubscribeRevoked = resolved.onRevoked(signedOut);
        void refreshBrowserSession(resolved);
      },
      (error: unknown) => {
        publishSession({
          status: "error",
          detail: `Could not read this phone’s sign-in: ${describeError(error)}`,
          retryAt: now(),
        });
      },
    );
  }

  function activateConnect(
    profile: Extract<ServerProfile, { mode: "connect" }>,
    client: ProfileClient,
  ): void {
    const scheduler = deps.createSessionScheduler();
    let disconnectRealtime: (() => void) | null = null;
    let lastVerifyAt = -Infinity;
    let refetchTimer: ReturnType<typeof setTimeout> | null = null;
    let remints = 0;
    let breaker: {
      retryAt: number;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    const publishSession = (session: SessionState): void => {
      if (snapshot?.client !== client) return;
      setSnapshot({
        ...snapshot,
        session:
          breaker !== null && session.status === "authenticated"
            ? {
                status: "error",
                detail: AUTH_FAILURE_BREAKER_DETAIL,
                retryAt: breaker.retryAt,
              }
            : session,
      });
    };
    const resetBreaker = (): void => {
      if (breaker === null) return;
      clearTimeout(breaker.timer);
      breaker = null;
    };
    const unsubscribe = scheduler.onStateChange((session) => {
      if (session.status === "authenticated") {
        if (!session.restored) lastVerifyAt = Date.now();
        refetchQueriesRejectedBeforeSession(client.queryClient);
        if (disconnectRealtime === null) {
          disconnectRealtime = connectProfileClient(client, deps.appState);
        }
      } else if (
        session.status === "auth-required" &&
        disconnectRealtime !== null
      ) {
        disconnectRealtime();
        disconnectRealtime = null;
      }
      publishSession(session);
    });
    const unbindAppState = bindSessionToAppState(scheduler, deps.appState);

    let verifying = false;
    const verifySession = (): void => {
      if (verifying) return;
      verifying = true;
      lastVerifyAt = Date.now();
      void scheduler
        .verifySession()
        .then((session) => {
          if (session.status === "authenticated") {
            client.realtime.probeOrReconnect();
          }
        })
        .finally(() => {
          verifying = false;
        });
    };
    const refetchRejectedSoon = (): void => {
      if (refetchTimer !== null) return;
      refetchTimer = setTimeout(() => {
        refetchTimer = null;
        refetchQueriesRejectedBeforeSession(client.queryClient);
      }, AUTH_FAILURE_REFETCH_DELAY_MS);
    };
    const tripBreaker = (): void => {
      const retryAt = Date.now() + AUTH_FAILURE_BREAKER_COOLDOWN_MS;
      breaker = {
        retryAt,
        timer: setTimeout(() => {
          breaker = null;
          publishSession(scheduler.getState());
          verifySession();
        }, AUTH_FAILURE_BREAKER_COOLDOWN_MS),
      };
      publishSession(scheduler.getState());
    };
    const unsubscribeAuthFailure = client.onAuthFailure(() => {
      if (breaker !== null) return;
      if (scheduler.getState().status !== "authenticated") return;
      const sinceVerify = Date.now() - lastVerifyAt;
      if (sinceVerify < AUTH_FAILURE_VERIFY_DEBOUNCE_MS) {
        refetchRejectedSoon();
        return;
      }
      if (verifying) return;
      if (sinceVerify >= AUTH_FAILURE_STREAK_WINDOW_MS) remints = 0;
      if (remints >= AUTH_FAILURE_MAX_REMINTS) {
        tripBreaker();
        return;
      }
      remints += 1;
      verifySession();
    });
    const unsubscribeConnected = client.realtime.onConnected(() => {
      remints = 0;
      if (breaker === null) return;
      resetBreaker();
      publishSession(scheduler.getState());
      refetchQueriesRejectedBeforeSession(client.queryClient);
    });
    const unsubscribeConnectFailed = client.realtime.onConnectFailed(
      (event) => {
        if (event.authRejected) return;
        if (client.realtime.isSuspended()) return;
        if (Date.now() - lastVerifyAt < CONNECT_FAILURE_VERIFY_INTERVAL_MS) {
          return;
        }
        verifySession();
      },
    );

    teardown = () => {
      unsubscribe();
      unbindAppState();
      unsubscribeAuthFailure();
      unsubscribeConnectFailed();
      unsubscribeConnected();
      if (refetchTimer !== null) {
        clearTimeout(refetchTimer);
        refetchTimer = null;
      }
      resetBreaker();
      disconnectRealtime?.();
      disconnectRealtime = null;
      scheduler.stop();
    };
    setSnapshot({ profile, client, session: scheduler.getState() });
    void scheduler.start(profile);
  }

  return {
    activate(profile) {
      if (profile === null) {
        teardownCurrent();
        setSnapshot(null);
        return;
      }
      const nextIdentity = connectionIdentity(profile);
      if (identity === nextIdentity && snapshot) {
        if (snapshot.profile !== profile) setSnapshot({ ...snapshot, profile });
        return;
      }
      teardownCurrent();
      identity = nextIdentity;
      const client = deps.registry.getClientForProfile(profile);
      if (profile.mode === "connect") {
        activateConnect(profile, client);
      } else if (profile.p2p !== undefined) {
        activateP2PDirect(
          profile as DirectServerProfile & { p2p: DirectServerP2P },
          client,
        );
      } else {
        activateDirect(profile, client);
      }
    },
    getSnapshot: () => snapshot,
    renewBrowserSession: () => renewCurrent?.() ?? Promise.resolve(false),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

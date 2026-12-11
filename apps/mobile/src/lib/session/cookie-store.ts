import type { DesktopSession } from "@bb/connect-client";
import type { DeviceBrowserSession } from "../device-auth";

export interface SessionCookieSpec {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expires: string;
}

export interface CookieStoreLike {
  set(
    url: string,
    cookie: SessionCookieSpec,
    useWebKit: boolean,
  ): Promise<unknown>;
  clearForUrl?(url: string): Promise<unknown>;
}

function cookieDomainMatches(domain: string, host: string): boolean {
  const bare = domain.replace(/^\./u, "").toLowerCase();
  return host === bare || host.endsWith(`.${bare}`);
}

export function sessionCookieSpec(
  session: DesktopSession,
  serverUrl: string,
): SessionCookieSpec {
  const { cookie } = session;
  const url = new URL(serverUrl);
  if (!cookieDomainMatches(cookie.domain, url.hostname)) {
    throw new Error(
      `Desktop-session cookie domain ${cookie.domain} does not match ${url.hostname}`,
    );
  }
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: "/",
    secure: url.protocol === "https:",
    httpOnly: true,
    expires: cookieExpiry(cookie.expiresAt),
  };
}

function cookieExpiry(at: number): string {
  return new Date(at).toISOString().replace(/Z$/u, "+00:00");
}

export function deviceBrowserCookieSpec(
  session: DeviceBrowserSession,
  serverUrl: string,
  cookieNamePrefix = "",
): SessionCookieSpec {
  const url = new URL(serverUrl);
  return {
    name: `${cookieNamePrefix}${session.cookieName}`,
    value: session.token,
    domain: url.hostname,
    path: "/",
    secure: url.protocol === "https:",
    httpOnly: true,
    expires: cookieExpiry(session.expiresAt),
  };
}

async function installCookieSpec(
  cookieStore: CookieStoreLike,
  serverUrl: string,
  spec: SessionCookieSpec,
): Promise<void> {
  await cookieStore.set(serverUrl, spec, false);
  await cookieStore.set(serverUrl, spec, true);
}

export async function installSessionCookie(
  cookieStore: CookieStoreLike,
  serverUrl: string,
  session: DesktopSession,
): Promise<void> {
  await installCookieSpec(
    cookieStore,
    serverUrl,
    sessionCookieSpec(session, serverUrl),
  );
}

export async function installDeviceBrowserCookie(
  cookieStore: CookieStoreLike,
  serverUrl: string,
  session: DeviceBrowserSession,
  cookieNamePrefix = "",
): Promise<void> {
  await installCookieSpec(
    cookieStore,
    serverUrl,
    deviceBrowserCookieSpec(session, serverUrl, cookieNamePrefix),
  );
}

export async function clearHostCookies(
  cookieStore: CookieStoreLike,
  serverUrl: string,
): Promise<void> {
  if (typeof cookieStore.clearForUrl === "function") {
    await cookieStore.clearForUrl(serverUrl);
  }
}

export async function installLoopbackAdmissionCookie(
  cookieStore: CookieStoreLike,
  serverUrl: string,
  cookieName: string,
  token: string,
): Promise<void> {
  const url = new URL(serverUrl);
  await installCookieSpec(cookieStore, serverUrl, {
    name: cookieName,
    value: token,
    domain: url.hostname,
    path: "/",
    secure: url.protocol === "https:",
    httpOnly: true,
    expires: cookieExpiry(Date.now() + 24 * 60 * 60_000),
  });
}

export async function clearLoopbackAdmissionCookie(
  cookieStore: CookieStoreLike,
  serverUrl: string,
  cookieName: string,
): Promise<void> {
  const url = new URL(serverUrl);
  await installCookieSpec(cookieStore, serverUrl, {
    name: cookieName,
    value: "",
    domain: url.hostname,
    path: "/",
    secure: url.protocol === "https:",
    httpOnly: true,
    expires: "1970-01-01T00:00:00.000+00:00",
  });
}

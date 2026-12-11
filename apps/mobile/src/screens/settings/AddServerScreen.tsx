import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { View, type TextInputInstance } from "react-native";
import { useProfiles } from "@/app-shell";
import {
  PROFILE_LABEL_MAX_LENGTH,
  checkDirectServer,
  pairDirectServer,
  validateDirectServerUrl,
  type DirectServerCheck,
} from "@/lib/profiles";
import type { DirectServerP2P } from "@/lib/profiles/profile";
import {
  createP2POnboardingSession,
  decodeP2PPairingUri,
  isP2PPairingUri,
  type P2POnboardingSession,
  type P2PPairingUriPayload,
} from "@/lib/p2p";
import { getMobileP2PTunnelController } from "@/lib/p2p/instance";
import { P2PScanner } from "@/lib/p2p/P2PScanner";
import type { DeviceAccessRecord } from "@/lib/device-auth";
import { getDeviceAccessStore, nativeDeviceCrypto } from "@/lib/native";
import { describeError } from "@/lib/describe-error";
import { describeThisDevice } from "@/lib/device-label";
import { createMobileFetch } from "@/lib/sdk/mobile-fetch";
import { Button, GroupedRow, Input, Text, toast } from "@/ui";
import { connectEnrollHref, rawPathHref } from "../shell/hrefs";
import { GroupedScreen } from "./GroupedScreen";
import { useBadgeColors } from "./settings-badges";
import { SettingsSection } from "./SettingsRows";

type SubmitState =
  | { phase: "idle" }
  | { phase: "probing" }
  | { phase: "failed"; message: string }
  | { phase: "needs-code"; serverUrl: string; message: string }
  | { phase: "pairing"; serverUrl: string }
  | { phase: "saving" };

function defaultLabel(serverUrl: string, p2p?: DirectServerP2P | null): string {
  if (p2p) {
    return `P2P (${p2p.serverPublicKey.slice(0, 8)})`;
  }
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
}

const pairingFetch = createMobileFetch((input, init) => fetch(input, init));

const URL_HELP =
  "Use your server’s LAN or Tailscale address, or paste a bb-p2p:// pairing URI.";

export function AddServerScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    serverUrl?: string;
    next?: string;
    profileId?: string;
  }>();
  const colors = useBadgeColors();
  const { profiles, addProfile, updateProfile, setActiveProfile } =
    useProfiles();
  const repairProfile = profiles.find(
    (profile) => profile.id === params.profileId && profile.mode === "direct",
  );
  const repair = repairProfile?.mode === "direct" ? repairProfile : null;
  const [url, setUrl] = useState(params.serverUrl ?? repair?.serverUrl ?? "");
  const [label, setLabel] = useState("");
  const [code, setCode] = useState("");
  const [urlTouched, setUrlTouched] = useState(false);
  const [scanningP2P, setScanningP2P] = useState(false);
  const [pendingP2P, setPendingP2P] = useState<DirectServerP2P | null>(
    repair?.p2p ?? null,
  );
  const p2pOnboardingRef = useRef<P2POnboardingSession | null>(null);
  if (p2pOnboardingRef.current === null) {
    const deviceName = describeThisDevice();
    p2pOnboardingRef.current = createP2POnboardingSession({
      controller: getMobileP2PTunnelController(),
      crypto: nativeDeviceCrypto,
      baseFetch: (input, init) => fetch(input, init),
      wrapMobileFetch: (fetchImpl) => createMobileFetch(fetchImpl),
      deviceName,
      deviceLabel: `bb mobile on ${deviceName}`,
    });
  }
  const [submit, setSubmit] = useState<SubmitState>(
    repair === null
      ? { phase: "idle" }
      : {
          phase: "needs-code",
          serverUrl: repair.serverUrl,
          message:
            "Enter a new sign-in code. On the server machine run “bb access pair”, or open Settings → Devices on a signed-in browser.",
        },
  );
  const labelRef = useRef<TextInputInstance>(null);

  const isP2PInput = isP2PPairingUri(url);
  const p2pValidation = isP2PInput
    ? (() => {
        try {
          return { ok: true as const, payload: decodeP2PPairingUri(url) };
        } catch (error) {
          return {
            ok: false as const,
            message: describeError(error),
          };
        }
      })()
    : null;
  const validation = validateDirectServerUrl(url);
  const showUrlError =
    urlTouched &&
    url.trim().length > 0 &&
    (p2pValidation !== null ? !p2pValidation.ok : !validation.ok);
  const urlErrorMessage =
    p2pValidation !== null && !p2pValidation.ok
      ? p2pValidation.message
      : !validation.ok
        ? validation.message
        : "";
  const insecure =
    p2pValidation === null &&
    validation.ok &&
    validation.warning === "insecure-http";
  const busy =
    submit.phase === "probing" ||
    submit.phase === "pairing" ||
    submit.phase === "saving";
  const awaitingCode =
    submit.phase === "needs-code" || submit.phase === "pairing";
  const firstRun = profiles.length === 0;

  const save = async (
    serverUrl: string,
    device: DeviceAccessRecord | null,
    p2p: DirectServerP2P | null = pendingP2P,
  ): Promise<void> => {
    setSubmit({ phase: "saving" });
    const access =
      device === null ? null : { credentialId: device.credentialId };
    try {
      if (device !== null) {
        await getDeviceAccessStore().write(device.credentialId, device);
      }
      if (repair !== null) {
        await updateProfile(repair.id, {
          access,
          ...(p2p !== null ? { serverUrl, p2p } : {}),
        });
        if (
          repair.access !== null &&
          repair.access.credentialId !== device?.credentialId
        ) {
          await getDeviceAccessStore().remove(repair.access.credentialId);
        }
        await setActiveProfile(repair.id);
        toast.success(`Signed in to ${repair.label} again`);
      } else {
        const trimmedLabel = label.trim();
        const profile = await addProfile({
          mode: "direct",
          serverUrl,
          label: (trimmedLabel || defaultLabel(serverUrl, p2p)).slice(
            0,
            PROFILE_LABEL_MAX_LENGTH,
          ),
          access,
          ...(p2p !== null ? { p2p } : {}),
        });
        await setActiveProfile(profile.id);
        toast.success(`Added ${profile.label}`);
      }
      setUrl("");
      if (p2p !== null) {
        p2pOnboardingRef.current?.clearPeer(p2p.serverPublicKey);
      }
      router.dismissTo("/");
      if (params.next?.startsWith("/")) router.push(rawPathHref(params.next));
    } catch (error) {
      setSubmit({ phase: "failed", message: describeError(error) });
    }
  };

  const settle = async (
    check: DirectServerCheck,
    p2p: DirectServerP2P | null = pendingP2P,
  ): Promise<void> => {
    switch (check.kind) {
      case "ready":
        await save(check.serverUrl, check.device, p2p);
        return;
      case "needs-code":
        setSubmit({
          phase: "needs-code",
          serverUrl: check.serverUrl,
          message: check.message,
        });
        return;
      case "failed":
        setSubmit({ phase: "failed", message: check.message });
        return;
    }
  };

  const connectP2P = async (payload: P2PPairingUriPayload): Promise<void> => {
    const controller = getMobileP2PTunnelController();
    if (!controller.isAvailable()) {
      setSubmit({
        phase: "failed",
        message: "Holepunch P2P transport is not available on this device.",
      });
      return;
    }
    setScanningP2P(false);
    setSubmit({ phase: "probing" });
    try {
      const result = await p2pOnboardingRef.current!.connectUri(
        payload,
        (stage, serverUrl) => {
          if (stage === "pairing" && serverUrl !== undefined) {
            setSubmit({ phase: "pairing", serverUrl });
          } else {
            setSubmit({ phase: "probing" });
          }
        },
      );
      setPendingP2P(result.p2p);
      await settle(result.check, result.p2p);
    } catch (error) {
      setSubmit({ phase: "failed", message: describeError(error) });
    }
  };

  const onSubmit = async () => {
    setUrlTouched(true);
    if (p2pValidation !== null) {
      if (!p2pValidation.ok) {
        setSubmit({ phase: "failed", message: p2pValidation.message });
        return;
      }
      await connectP2P(p2pValidation.payload);
      return;
    }
    if (
      pendingP2P !== null &&
      p2pOnboardingRef.current?.getRetained(pendingP2P.serverPublicKey)
        ?.redeemedDevice !== null &&
      p2pOnboardingRef.current?.getRetained(pendingP2P.serverPublicKey)
        ?.redeemedDevice !== undefined
    ) {
      setSubmit({ phase: "probing" });
      try {
        const result = await p2pOnboardingRef.current.redeemCode(
          pendingP2P,
          code,
        );
        setPendingP2P(result.p2p);
        await settle(result.check, result.p2p);
      } catch (error) {
        setSubmit({ phase: "failed", message: describeError(error) });
      }
      return;
    }
    if (!validation.ok) {
      setSubmit({ phase: "failed", message: validation.message });
      return;
    }
    setPendingP2P(null);
    setSubmit({ phase: "probing" });
    await settle(await checkDirectServer(validation.serverUrl, fetch), null);
  };

  const onPair = async () => {
    if (submit.phase !== "needs-code") return;
    setSubmit({ phase: "pairing", serverUrl: submit.serverUrl });
    if (pendingP2P !== null) {
      try {
        const result = await p2pOnboardingRef.current!.redeemCode(
          pendingP2P,
          code,
        );
        setPendingP2P(result.p2p);
        await settle(result.check, result.p2p);
      } catch (error) {
        setSubmit({ phase: "failed", message: describeError(error) });
      }
      return;
    }
    await settle(
      await pairDirectServer({
        serverUrl: submit.serverUrl,
        code,
        label: `bb mobile on ${describeThisDevice()}`,
        crypto: nativeDeviceCrypto,
        fetchImpl: pairingFetch,
      }),
      null,
    );
  };

  const onP2PScanned = (payload: P2PPairingUriPayload, rawUri: string) => {
    setUrl(rawUri);
    setUrlTouched(true);
    void connectP2P(payload);
  };

  return (
    <>
      <Stack.Screen
        options={{
          title:
            repair !== null
              ? `Sign in to ${repair.label}`
              : firstRun
                ? "Connect to a bb server"
                : "Add server",
        }}
      />
      <GroupedScreen testID="add-server-screen">
        {repair === null ? (
          <SettingsSection footnote="Pair directly peer-to-peer with no cloud relay using a bb-p2p:// QR code from bb Settings → Holepunch P2P.">
            <GroupedRow
              title={
                scanningP2P ? "Stop P2P QR scanner" : "Pair with Holepunch P2P"
              }
              badge={{
                icon: "GridView",
                symbol: "qrcode.viewfinder",
                color: scanningP2P ? colors.gray : colors.green,
              }}
              onPress={() => setScanningP2P((value) => !value)}
              disabled={busy}
              testID="add-server-p2p-scan"
            />
          </SettingsSection>
        ) : null}

        {repair === null && scanningP2P ? (
          <P2PScanner active={!busy} onScanned={onP2PScanned} />
        ) : null}

        {repair === null ? (
          <SettingsSection footnote="Pair through getbb.app from anywhere: scan or type a pairing code from bb Settings → Mobile.">
            <GroupedRow
              title="Connect with bb connect"
              badge={{ icon: "Globe", symbol: "globe", color: colors.blue }}
              trailing="chevron"
              onPress={() => router.push(connectEnrollHref())}
              disabled={busy}
              testID="add-server-connect"
            />
          </SettingsSection>
        ) : null}

        {repair === null ? (
          <SettingsSection
            title="Server URL or P2P URI"
            footnote={
              showUrlError ? (
                <Text
                  variant="footnote"
                  tone="destructive"
                  testID="server-url-error"
                >
                  {urlErrorMessage}
                </Text>
              ) : insecure ? (
                <Text
                  variant="footnote"
                  tone="warning"
                  testID="server-url-warning"
                >
                  Plain http is unencrypted: anyone on this network can read
                  your threads. Prefer https (Tailscale Serve) outside a trusted
                  LAN.
                </Text>
              ) : (
                URL_HELP
              )
            }
          >
            <View className="px-1">
              <Input
                value={url}
                onChangeText={(next) => {
                  setUrl(next);
                  if (
                    submit.phase === "failed" ||
                    submit.phase === "needs-code"
                  ) {
                    setSubmit({ phase: "idle" });
                  }
                }}
                onBlur={() => setUrlTouched(true)}
                placeholder="https://bb.example.ts.net or bb-p2p://..."
                keyboardType="url"
                textContentType="URL"
                autoCapitalize="none"
                autoCorrect={false}
                autoFocus
                returnKeyType="next"
                submitBehavior="submit"
                onSubmitEditing={() => labelRef.current?.focus()}
                invalid={showUrlError}
                mono
                grouped
                editable={!busy}
                testID="server-url-input"
              />
            </View>
            <View className="px-1">
              <Input
                ref={labelRef}
                value={label}
                onChangeText={setLabel}
                placeholder={
                  p2pValidation?.ok
                    ? `Label (P2P ${p2pValidation.payload.serverPublicKeyB64Url.slice(0, 8)})`
                    : validation.ok
                      ? `Label (${defaultLabel(validation.serverUrl)})`
                      : "Label (optional)"
                }
                maxLength={PROFILE_LABEL_MAX_LENGTH}
                autoCapitalize="words"
                returnKeyType="go"
                onSubmitEditing={() => void onSubmit()}
                grouped
                editable={!busy}
                testID="server-label-input"
              />
            </View>
          </SettingsSection>
        ) : null}

        {awaitingCode ? (
          <SettingsSection
            title="Sign-in code"
            footnote={
              submit.phase === "needs-code" ? (
                <Text variant="footnote" testID="server-code-help">
                  {submit.message}
                </Text>
              ) : null
            }
          >
            <View className="px-1">
              <Input
                value={code}
                onChangeText={setCode}
                placeholder="XXXXX-XXXXX"
                autoCapitalize="characters"
                autoCorrect={false}
                autoFocus
                returnKeyType="go"
                onSubmitEditing={() => void onPair()}
                mono
                grouped
                editable={!busy}
                testID="server-code-input"
              />
            </View>
          </SettingsSection>
        ) : null}

        <View className="gap-2">
          <Button
            onPress={() => void (awaitingCode ? onPair() : onSubmit())}
            loading={busy}
            disabled={
              awaitingCode ? code.trim().length === 0 : url.trim().length === 0
            }
            icon="ArrowRight"
            iconPosition="right"
            testID="add-server-submit"
          >
            {submit.phase === "probing"
              ? "Checking server…"
              : submit.phase === "pairing"
                ? "Signing in…"
                : submit.phase === "saving"
                  ? "Saving…"
                  : awaitingCode
                    ? "Sign in"
                    : "Connect"}
          </Button>
          {submit.phase === "failed" ? (
            <Text
              variant="footnote"
              tone="destructive"
              className="px-4"
              selectable
              testID="add-server-error"
            >
              {submit.message}
            </Text>
          ) : null}
        </View>
      </GroupedScreen>
    </>
  );
}

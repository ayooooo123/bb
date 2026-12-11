import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { toast } from "sonner";
import {
  definePluginApp,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb/shared-ui/button";
import { CopyIconButton } from "@bb/shared-ui/copy-button";
import { Icon } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import { useSdkClipboardCopy } from "@bb/shared-ui/sdk-clipboard-copy";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@bb/shared-ui/tooltip";
import type { holepunchP2pRpcContract } from "./src/rpc.js";
import {
  HOLEPUNCH_P2P_REALTIME_CHANNEL,
  holepunchP2PStatusSchema,
  type HolepunchP2PStatus,
  type PairedDeviceInfo,
  type PairingOfferInfo,
} from "./src/types.js";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asStatus(value: unknown): HolepunchP2PStatus | null {
  const parsed = holepunchP2PStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

type Tone = "ok" | "warn" | "bad" | "muted";

function toneOf(state: HolepunchP2PStatus["state"]): Tone {
  switch (state) {
    case "running":
      return "ok";
    case "starting":
      return "warn";
    case "error":
      return "bad";
    case "stopped":
      return "muted";
  }
}

function titleOf(state: HolepunchP2PStatus["state"]): string {
  switch (state) {
    case "running":
      return "Listening on Holepunch P2P";
    case "starting":
      return "Starting Holepunch P2P…";
    case "error":
      return "Holepunch P2P error";
    case "stopped":
      return "Holepunch P2P stopped";
  }
}

function StatusDot({ tone }: { tone: Tone }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "ok" && "bg-success",
        tone === "warn" && "bg-warning",
        tone === "bad" && "bg-destructive",
        tone === "muted" && "bg-muted-foreground/50",
      )}
    />
  );
}

function CopyTextButton({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useSdkClipboardCopy({ text });
  return (
    <CopyIconButton
      label={label}
      className="size-6 shrink-0 rounded-md hover:bg-state-hover"
      iconClassName="size-3.5"
      copied={copied}
      onCopy={() => void copy()}
    />
  );
}

function QrCodeImage({ value, alt }: { value: string; alt: string }) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, { margin: 1, width: 280 }).then(
      (url) => {
        if (!cancelled) setDataUrl(url);
      },
      () => {
        if (!cancelled) setDataUrl(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [value]);

  if (dataUrl === null) {
    return null;
  }
  return (
    <img
      src={dataUrl}
      alt={alt}
      className="size-36 rounded-md border border-border bg-white p-1.5"
    />
  );
}

function RefreshButton({ onClick }: { onClick: () => void }) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0 text-muted-foreground"
            aria-label="Refresh status"
            onClick={onClick}
          >
            <Icon name="RotateCcw" className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Refresh status</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function PairedDeviceRow({
  device,
  revoking,
  onRevoke,
}: {
  device: PairedDeviceInfo;
  revoking: boolean;
  onRevoke: (deviceId: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background/60 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="truncate text-sm font-medium text-foreground">
          {device.name}
        </p>
        <p className="truncate font-mono text-xs text-muted-foreground">
          {device.deviceId} · {device.peerPublicKeyB64Url.slice(0, 14)}…
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={revoking}
        onClick={() => onRevoke(device.deviceId)}
      >
        Revoke
      </Button>
    </div>
  );
}

function useHolepunchP2P() {
  const rpc = useRpc<typeof holepunchP2pRpcContract>();
  const connectionState = useRealtimeConnectionState();
  const [status, setStatus] = useState<HolepunchP2PStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offer, setOffer] = useState<PairingOfferInfo | null>(null);
  const [pairing, setPairing] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const latest = useRef(0);

  const accept = useCallback((value: unknown) => {
    const next = asStatus(value);
    if (next === null) return;
    latest.current += 1;
    setStatus(next);
    setLoadError(null);
  }, []);

  const refetch = useCallback(() => {
    const request = ++latest.current;
    rpc.call("status", null).then(
      (result) => {
        if (request !== latest.current) return;
        const next = asStatus(result);
        setStatus(next);
        setLoadError(next === null ? "Unexpected P2P status payload." : null);
      },
      (error: unknown) => {
        if (request !== latest.current) return;
        setLoadError(errorText(error));
      },
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  const previousConnectionState = useRef(connectionState);
  useEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = connectionState;
    if (connectionState === "connected" && previous !== "connected") {
      refetch();
    }
  }, [connectionState, refetch]);

  useRealtime(HOLEPUNCH_P2P_REALTIME_CHANNEL, accept);

  const createOffer = useCallback(() => {
    setPairing(true);
    rpc.call("pair", {}).then(
      (result) => {
        setOffer(result);
        setPairing(false);
        refetch();
      },
      (error: unknown) => {
        setPairing(false);
        toast.error("Couldn't create pairing code", {
          description: errorText(error),
        });
      },
    );
  }, [refetch, rpc]);

  const revoke = useCallback(
    (deviceId: string) => {
      setRevokingId(deviceId);
      rpc.call("revoke", { deviceId }).then(
        (result) => {
          accept(result.status);
          setRevokingId(null);
          toast.success(`Revoked ${result.device.name}`);
        },
        (error: unknown) => {
          setRevokingId(null);
          toast.error("Couldn't revoke device", {
            description: errorText(error),
          });
          refetch();
        },
      );
    },
    [accept, refetch, rpc],
  );

  return {
    status,
    loadError,
    offer,
    pairing,
    revokingId,
    refetch,
    createOffer,
    revoke,
  };
}

function HolepunchP2PSettingsSection() {
  const {
    status,
    loadError,
    offer,
    pairing,
    revokingId,
    refetch,
    createOffer,
    revoke,
  } = useHolepunchP2P();

  if (loadError !== null) {
    return (
      <p role="alert" className="text-sm text-destructive-text">
        Failed to load Holepunch P2P status: {loadError}
      </p>
    );
  }
  if (status === null) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
        <div className="-mr-1.5 flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2" role="status">
            <StatusDot tone={toneOf(status.state)} />
            <span className="truncate text-sm font-medium">
              {titleOf(status.state)}
            </span>
          </div>
          <RefreshButton onClick={refetch} />
        </div>

        {status.publicKeyB64Url !== null ? (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Server peer key</p>
            <div className="flex min-w-0 items-center gap-1.5">
              <code className="truncate font-mono text-xs text-foreground">
                {status.publicKeyB64Url}
              </code>
              <CopyTextButton
                text={status.publicKeyB64Url}
                label="Copy server peer key"
              />
            </div>
          </div>
        ) : null}

        <p className="text-xs text-subtle-foreground">
          {status.activeConnections} active connection
          {status.activeConnections === 1 ? "" : "s"} ·{" "}
          {status.pairedDeviceCount} paired device
          {status.pairedDeviceCount === 1 ? "" : "s"} · forwards to{" "}
          {status.target}
        </p>

        {status.error !== null ? (
          <p role="alert" className="text-xs text-destructive-text">
            {status.error}
          </p>
        ) : null}

        <div className="pt-1">
          <Button size="sm" disabled={pairing} onClick={createOffer}>
            {pairing ? "Generating…" : "Pair Phone"}
          </Button>
        </div>

        {offer !== null ? (
          <div className="mt-2 space-y-2 rounded-md border border-border bg-background/60 p-3">
            <p className="text-xs font-medium text-foreground">
              Holepunch P2P pairing URI — pair with a P2P-enabled mobile client
              (Phase 3) or CLI P2P client
            </p>
            <p className="text-xs text-muted-foreground">
              Standard bb Connect QR scanners do not accept bb-p2p:// URIs.
            </p>
            <QrCodeImage
              value={offer.uri}
              alt="Holepunch P2P pairing QR code"
            />
            <div className="flex min-w-0 items-center gap-1.5">
              <code className="truncate font-mono text-xs text-foreground">
                {offer.uri}
              </code>
              <CopyTextButton text={offer.uri} label="Copy pairing URI" />
            </div>
            <p className="text-xs text-muted-foreground">
              Single-use token · expires{" "}
              {new Date(offer.expiresAt).toLocaleTimeString()}
            </p>
          </div>
        ) : null}
      </div>

      <div className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
        <p className="text-sm font-medium text-foreground">Paired devices</p>
        {status.devices.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No mobile devices paired yet. Click Pair Phone to generate a
            one-time QR code.
          </p>
        ) : (
          <div className="space-y-2">
            {status.devices.map((device) => (
              <PairedDeviceRow
                key={device.deviceId}
                device={device}
                revoking={revokingId === device.deviceId}
                onRevoke={revoke}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "holepunch-p2p",
    component: HolepunchP2PSettingsSection,
  });
});

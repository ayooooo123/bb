import { CameraView, useCameraPermissions } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { Button, GROUPED_CARD_RADIUS, Icon, Text } from "@/ui";
import {
  tryDecodeP2PPairingUri,
  type P2PPairingUriPayload,
} from "./pairing-uri";

interface P2PScannerProps {
  onScanned: (payload: P2PPairingUriPayload, rawUri: string) => void;
  active: boolean;
}

const CARD_STYLE = {
  borderRadius: GROUPED_CARD_RADIUS,
  borderCurve: "continuous" as const,
};

export function P2PScanner({ onScanned, active }: P2PScannerProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [lastIgnored, setLastIgnored] = useState<string | null>(null);
  const handledRef = useRef(false);

  useEffect(() => {
    if (active) handledRef.current = false;
  }, [active]);

  if (!permission) return null;
  if (!permission.granted) {
    return (
      <View
        className="items-center gap-4 border border-border bg-surface-grouped-cell px-6 py-6"
        style={CARD_STYLE}
        testID="p2p-scanner-permission"
      >
        <Icon name="Camera" size={32} />
        <Text variant="bodyLarge" className="text-center">
          bb needs the camera to scan the Holepunch P2P pairing QR code.
        </Text>
        {permission.canAskAgain ? (
          <Button onPress={() => void requestPermission()}>Allow camera</Button>
        ) : (
          <Button
            variant="outline"
            onPress={() => void Linking.openSettings()}
            icon="Settings"
          >
            Open Settings
          </Button>
        )}
      </View>
    );
  }

  return (
    <View className="gap-2">
      <View
        className="overflow-hidden bg-surface-grouped-cell"
        style={[CARD_STYLE, { height: 240 }]}
        testID="p2p-scanner"
      >
        <CameraView
          style={{ flex: 1 }}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={
            active
              ? ({ data }) => {
                  if (handledRef.current) return;
                  const parsed = tryDecodeP2PPairingUri(data);
                  if (!parsed) {
                    setLastIgnored(data.slice(0, 40));
                    return;
                  }
                  handledRef.current = true;
                  setLastIgnored(null);
                  onScanned(parsed, data.trim());
                }
              : undefined
          }
        />
      </View>
      <Text variant="footnote" tone="muted" className="px-4">
        {lastIgnored
          ? `Not a bb-p2p:// pairing QR code: ${lastIgnored}`
          : "Point the camera at the QR code in bb Settings → Holepunch P2P → Pair Phone."}
      </Text>
    </View>
  );
}

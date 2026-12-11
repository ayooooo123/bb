import { nativeAppState } from "../native/app-state";
import { defaultBbHolepunchP2pBridge } from "./native-bridge";
import {
  createMobileP2PTunnelController,
  type MobileP2PTunnelController,
} from "./tunnel-controller";

let controllerInstance: MobileP2PTunnelController | null = null;

export function getMobileP2PTunnelController(): MobileP2PTunnelController {
  if (controllerInstance === null) {
    controllerInstance = createMobileP2PTunnelController({
      bridge: defaultBbHolepunchP2pBridge,
      appState: nativeAppState,
    });
  }
  return controllerInstance;
}

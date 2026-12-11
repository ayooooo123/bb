import { createTicketSocketFactory } from "@/lib/device-auth";
import { getDeviceAuthRegistry, getProfileStore } from "@/lib/native";
import {
  appendP2PLoopbackTokenToSocketUrl,
  withP2PLoopbackFetchHeader,
} from "@/lib/p2p";
import { getMobileP2PTunnelController } from "@/lib/p2p/instance";
import { createServerMovedProfileHandler } from "@/lib/profiles/server-moved";
import {
  createProfileClientRegistry,
  type ProfileClientRegistry,
} from "@/lib/sdk";
import { toast } from "@/ui/Toast";

let instance: ProfileClientRegistry | null = null;

export function getAppProfileClientRegistry(): ProfileClientRegistry {
  if (!instance) {
    const serverMoved = createServerMovedProfileHandler({
      store: getProfileStore(),
      notify: (message) => {
        toast.info(message);
      },
    });
    const deviceAuth = getDeviceAuthRegistry();
    const p2pController = getMobileP2PTunnelController();
    const p2pAwareFetch = withP2PLoopbackFetchHeader(
      (input, init) => deviceAuth.fetch(input, init),
      (url) => p2pController.getLoopbackTokenForUrl(url),
    );
    instance = createProfileClientRegistry({
      sdk: {
        fetch: p2pAwareFetch,
        realtime: {
          socketFactory: createTicketSocketFactory({
            resolveUrl: (url) => {
              const token = p2pController.getLoopbackTokenForUrl(url);
              const authResolved = deviceAuth.socketUrlResolver(url);
              if (authResolved !== null) {
                return authResolved.then((resolved) =>
                  appendP2PLoopbackTokenToSocketUrl(resolved, token),
                );
              }
              return token !== null
                ? Promise.resolve(appendP2PLoopbackTokenToSocketUrl(url, token))
                : null;
            },
          }),
        },
      },
      onServerMoved: (profileId, moved) => {
        serverMoved.handle(profileId, moved).catch((error: unknown) => {
          toast.error("Could not update the server address", {
            description: error instanceof Error ? error.message : String(error),
          });
        });
      },
    });
  }
  return instance;
}

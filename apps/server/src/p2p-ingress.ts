import { serve } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import { Server as HttpServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export const P2P_REMOTE_ADDRESS_SENTINEL = "p2p";
export const BB_P2P_INGRESS_URL_SYMBOL = Symbol.for(
  "bb.holepunchP2p.ingressBaseUrl",
);

const remoteP2PSockets = new WeakSet<Socket>();

export interface P2PIngressListener {
  server: HttpServer;
  port: number;
  baseUrl: string;
  close(): Promise<void>;
}

export function isRemoteP2PRequest(context: { env?: unknown }): boolean {
  const env = context.env as { incoming?: IncomingMessage } | undefined;
  const socket = env?.incoming?.socket;
  return socket !== undefined && remoteP2PSockets.has(socket);
}

export function registerP2PIngressBaseUrl(baseUrl: string | null): void {
  const store = globalThis as Record<symbol, string | undefined>;
  if (baseUrl === null) {
    delete store[BB_P2P_INGRESS_URL_SYMBOL];
    return;
  }
  store[BB_P2P_INGRESS_URL_SYMBOL] = baseUrl;
}

export function getRegisteredP2PIngressBaseUrl(): string | null {
  const store = globalThis as Record<symbol, unknown>;
  const value = store[BB_P2P_INGRESS_URL_SYMBOL];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function startP2PIngressListener(args: {
  fetch: Parameters<typeof serve>[0]["fetch"];
  injectWebSocket?: (server: HttpServer) => void;
}): Promise<P2PIngressListener> {
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: args.fetch,
  });
  if (!(server instanceof HttpServer)) {
    throw new Error("The bb P2P ingress listener must be an HTTP/1.1 server");
  }
  server.on("connection", (socket: Socket) => {
    remoteP2PSockets.add(socket);
  });
  args.injectWebSocket?.(server);

  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      server.once("listening", onListening);
      server.once("error", onError);
    });
  }

  const address = server.address() as AddressInfo | null;
  if (address === null || typeof address === "string") {
    throw new Error("Failed to determine bound port for P2P ingress listener");
  }

  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}

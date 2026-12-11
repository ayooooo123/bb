declare module "hyperdht" {
  import type { Duplex } from "node:stream";

  export interface HyperDHTNodeAddress {
    host: string;
    port: number;
  }

  export interface HyperDHTKeyPair {
    publicKey: Uint8Array;
    secretKey: Uint8Array;
  }

  export type HyperDHTStream = Duplex & {
    remotePublicKey?: Uint8Array;
    userData?: unknown;
  };

  export interface HyperDHTServer {
    relayAddresses?: readonly HyperDHTNodeAddress[];
    listen(keyPair: {
      publicKey: Buffer | Uint8Array;
      secretKey: Buffer | Uint8Array;
    }): Promise<void>;
    close(): Promise<void>;
    on?(event: "error", listener: (error: Error) => void): unknown;
  }

  export default class HyperDHT {
    constructor(options?: {
      bootstrap?: readonly string[];
      nodes?: readonly HyperDHTNodeAddress[];
      ephemeral?: boolean;
      host?: string;
      port?: number;
      connectionKeepAlive?: number | false;
      keyPair?: {
        publicKey: Buffer | Uint8Array;
        secretKey: Buffer | Uint8Array;
      };
    });
    static keyPair(seed?: Uint8Array | Buffer): HyperDHTKeyPair;
    ready(): Promise<void>;
    fullyBootstrapped?(): Promise<void>;
    address(): { host: string; family: number; port: number };
    toArray(options?: { limit?: number }): HyperDHTNodeAddress[];
    findPeer(remotePublicKey: Uint8Array | Buffer): AsyncIterable<unknown>;
    createServer(
      options: {
        reusableSocket?: boolean;
        relayThrough?: Uint8Array | Buffer | null;
        firewall?: (
          remotePublicKey: Uint8Array,
          remoteHandshakePayload: unknown,
          addr: unknown,
        ) => boolean;
      },
      onConnection: (conn: HyperDHTStream) => void,
    ): HyperDHTServer;
    connect(
      remotePublicKey: Uint8Array | Buffer,
      options?: {
        reusableSocket?: boolean;
        relayAddresses?: readonly HyperDHTNodeAddress[];
        relayThrough?: Uint8Array | Buffer | null;
        fastOpen?: boolean;
        localConnection?: boolean;
        keyPair?: {
          publicKey: Buffer | Uint8Array;
          secretKey: Buffer | Uint8Array;
        };
      },
    ): HyperDHTStream;
    on?(event: "error", listener: (error: Error) => void): unknown;
    refresh(): void;
    suspend?(): Promise<void>;
    resume?(): Promise<void>;
    destroy(): Promise<void>;
  }
}

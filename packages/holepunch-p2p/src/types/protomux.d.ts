declare module "protomux" {
  import type { Duplex } from "node:stream";

  export interface ProtomuxCodecState {
    buffer: Uint8Array | null;
    start: number;
    end: number;
  }

  export interface ProtomuxCodec<T = unknown> {
    preencode(state: ProtomuxCodecState, value: T): void;
    encode(state: ProtomuxCodecState, value: T): void;
    decode(state: ProtomuxCodecState): T;
  }

  export interface ProtomuxMessage<T> {
    send(value: T): boolean;
  }

  export interface ProtomuxChannelMessageSpec<T> {
    encoding: ProtomuxCodec<T>;
    onmessage?: (value: T) => void;
  }

  export interface ProtomuxChannel {
    opened: boolean;
    closed: boolean;
    destroyed: boolean;
    messages: ProtomuxMessage<unknown>[];
    open(handshake?: unknown): void;
    close(): void;
    addMessage<T>(spec: ProtomuxChannelMessageSpec<T>): ProtomuxMessage<T>;
  }

  export default class Protomux {
    stream: Duplex;
    constructor(stream: Duplex);
    static from(stream: Duplex): Protomux;
    createChannel(options: {
      protocol: string;
      id?: Uint8Array | null;
      unique?: boolean;
      handshake?: ProtomuxCodec<unknown> | null;
      onopen?: (handshake: unknown) => void;
      onclose?: () => void;
      ondestroy?: () => void;
      ondrain?: () => void;
    }): ProtomuxChannel | null;
    pair(
      options: { protocol: string; id?: Uint8Array | null },
      notify: (id: Uint8Array | null) => void,
    ): void;
    cork(): void;
    uncork(): void;
    destroy(error?: Error): void;
    protected _safeDestroy(error?: unknown): void;
    protected _warn(error?: unknown): void;
  }
}

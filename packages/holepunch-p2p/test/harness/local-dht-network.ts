import HyperDHT, { type HyperDHTStream } from "hyperdht";

export class LocalDhtNetwork {
  private readonly nodes: HyperDHT[] = [];
  readonly bootstrapAddr: string;

  private constructor(
    bootstrapAddr: string,
    bootstrapNode: HyperDHT,
    relayPeer: HyperDHT,
  ) {
    this.bootstrapAddr = bootstrapAddr;
    this.nodes.push(bootstrapNode, relayPeer);
  }

  static async create(): Promise<LocalDhtNetwork> {
    const bootstrapNode = new HyperDHT({ ephemeral: false, bootstrap: [] });
    bootstrapNode.on?.("error", () => {});
    await bootstrapNode.ready();
    if (typeof bootstrapNode.fullyBootstrapped === "function") {
      await bootstrapNode.fullyBootstrapped();
    }
    const bootstrapAddr = `127.0.0.1:${bootstrapNode.address().port}`;

    const relayPeer = new HyperDHT({
      ephemeral: false,
      bootstrap: [bootstrapAddr],
    });
    relayPeer.on?.("error", () => {});
    await relayPeer.ready();
    if (typeof relayPeer.fullyBootstrapped === "function") {
      await relayPeer.fullyBootstrapped();
    }

    return new LocalDhtNetwork(bootstrapAddr, bootstrapNode, relayPeer);
  }

  async createClientDht(): Promise<HyperDHT> {
    const clientDht = new HyperDHT({
      ephemeral: true,
      bootstrap: [this.bootstrapAddr],
    });
    clientDht.on?.("error", () => {});
    await clientDht.ready();
    if (typeof clientDht.fullyBootstrapped === "function") {
      await clientDht.fullyBootstrapped();
    }
    this.nodes.push(clientDht);
    return clientDht;
  }

  async connectRaw(
    serverPublicKey: Uint8Array,
    keyPair: { publicKey: Uint8Array; secretKey: Uint8Array },
  ): Promise<HyperDHTStream> {
    const clientDht = await this.createClientDht();
    const conn = clientDht.connect(Buffer.from(serverPublicKey), {
      reusableSocket: true,
      fastOpen: true,
      localConnection: true,
      keyPair: {
        publicKey: Buffer.from(keyPair.publicKey),
        secretKey: Buffer.from(keyPair.secretKey),
      },
    });
    conn.on("error", () => {});
    return conn;
  }

  async destroy(): Promise<void> {
    while (this.nodes.length > 0) {
      const node = this.nodes.pop();
      await node?.destroy().catch(() => {});
    }
  }
}

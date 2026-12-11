import { describe, expect, it } from "vitest";
import {
  createFakeDpopServer,
  FAKE_SERVER_URL,
  nodeDeviceCrypto,
} from "../device-auth/fake-dpop-server";
import type { DeviceAccessRecord } from "../device-auth";
import {
  adoptDirectDevice,
  checkDirectServer,
  pairDirectServer,
  probeDirectServerWithDevice,
} from "./direct-pairing";

function server() {
  return createFakeDpopServer({ validCode: "ABCDE-FGHJK", now: Date.now });
}

describe("direct server sign-in", () => {
  it("asks for a code when the server refuses an unsigned probe", async () => {
    const fake = server();
    expect(await checkDirectServer(FAKE_SERVER_URL, fake.fetch)).toMatchObject({
      kind: "needs-code",
      serverUrl: FAKE_SERVER_URL,
    });
  });

  it("pairs with a device key and proves the sign-in with a signed probe", async () => {
    const fake = server();
    const result = await pairDirectServer({
      serverUrl: FAKE_SERVER_URL,
      code: "abcde fghjk".toUpperCase().replace(" ", "-"),
      label: "bb mobile on test",
      crypto: nodeDeviceCrypto,
      fetchImpl: fake.fetch,
    });
    expect(result).toMatchObject({
      kind: "ready",
      device: { credentialId: "acc_phone", privateJwk: { kty: "EC" } },
    });
    expect(fake.calls).toEqual([
      "POST /api/v1/access/pairings/redeem",
      "GET /health",
      "GET /api/v1/system/config",
    ]);
  });

  it("keeps asking for a code after a wrong one", async () => {
    const fake = server();
    expect(
      await pairDirectServer({
        serverUrl: FAKE_SERVER_URL,
        code: "WRONG-CODE0",
        label: "bb mobile on test",
        crypto: nodeDeviceCrypto,
        fetchImpl: fake.fetch,
      }),
    ).toMatchObject({
      kind: "needs-code",
      message: expect.stringContaining("wrong"),
    });
  });

  it("stores the adopted device key only when the code pairs", async () => {
    const written = new Map<string, DeviceAccessRecord>();
    const store = {
      read: async (id: string) => written.get(id) ?? null,
      write: async (id: string, record: DeviceAccessRecord) => {
        written.set(id, record);
      },
      remove: async (id: string) => {
        written.delete(id);
      },
    };
    const args = {
      serverUrl: FAKE_SERVER_URL,
      label: "bb mobile on test",
      crypto: nodeDeviceCrypto,
      store,
    };
    expect(
      await adoptDirectDevice({
        ...args,
        code: "WRONG-CODE0",
        fetchImpl: server().fetch,
      }),
    ).toBeNull();
    expect(written.size).toBe(0);

    const device = await adoptDirectDevice({
      ...args,
      code: "ABCDE-FGHJK",
      fetchImpl: server().fetch,
    });
    expect(device?.credentialId).toBe("acc_phone");
    expect(written.get("acc_phone")).toEqual(device);
  });

  it("returns the redeemed device record on transient probe failure so retry skips re-redeeming", async () => {
    const fake = server();
    let failHealthOnce = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (new URL(url).pathname === "/health" && failHealthOnce) {
        failHealthOnce = false;
        throw new Error("temporary failure");
      }
      return fake.fetch(input, init);
    };

    const first = await pairDirectServer({
      serverUrl: FAKE_SERVER_URL,
      code: "ABCDE-FGHJK",
      label: "bb mobile on test",
      crypto: nodeDeviceCrypto,
      fetchImpl: flakyFetch,
    });
    expect(first.kind).toBe("failed");
    if (first.kind !== "failed" || first.device === undefined) {
      throw new Error("expected failed check with retained device");
    }

    const retried = await probeDirectServerWithDevice({
      serverUrl: FAKE_SERVER_URL,
      record: first.device,
      crypto: nodeDeviceCrypto,
      fetchImpl: flakyFetch,
    });
    expect(retried.kind).toBe("ready");
    expect(
      fake.calls.filter(
        (call) => call === "POST /api/v1/access/pairings/redeem",
      ),
    ).toHaveLength(1);
  });
});

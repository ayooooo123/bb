import { setRequireSignIn } from "@bb/db";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createServerErrorHandler } from "../../src/errors.js";
import { registerInternalHostRoutes } from "../../src/internal/hosts.js";
import {
  P2P_REMOTE_ADDRESS_SENTINEL,
  startP2PIngressListener,
} from "../../src/p2p-ingress.js";
import {
  isHttpsRequest,
  isLoopbackPeer,
  resolveRequestAccess,
} from "../../src/request-access.js";
import { TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY } from "../../src/request-context.js";
import { startTestServer, testLogger } from "../helpers/test-app.js";

describe("P2P ingress privilege boundary", () => {
  it("denies /internal/* and machine-local host enrollment over P2P ingress even when requireSignIn is off", async () => {
    const server = await startTestServer();
    setRequireSignIn(server.db, false);
    const p2pIngress = await startP2PIngressListener({
      fetch: server.app.fetch,
    });

    try {
      const localEnrollRes = await fetch(
        `${server.baseUrl}/internal/hosts/enroll-key`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hostId: "host_local_allowed" }),
        },
      );
      expect(localEnrollRes.status).toBe(201);

      const p2pEnrollRes = await fetch(
        `${p2pIngress.baseUrl}/internal/hosts/enroll-key`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hostId: "host_p2p_denied" }),
        },
      );
      expect(p2pEnrollRes.status).toBe(403);
      const p2pEnrollBody = (await p2pEnrollRes.json()) as { code: string };
      expect(p2pEnrollBody.code).toBe("p2p_internal_route_forbidden");

      const p2pEnrollHostRes = await fetch(
        `${p2pIngress.baseUrl}/internal/hosts/enroll`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hostId: "host_p2p_denied",
            hostName: "Remote",
          }),
        },
      );
      expect(p2pEnrollHostRes.status).toBe(403);

      const healthRes = await fetch(`${p2pIngress.baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const sessionRes = await fetch(
        `${p2pIngress.baseUrl}/api/v1/access/session`,
      );
      expect(sessionRes.status).toBe(200);

      expect(isLoopbackPeer(P2P_REMOTE_ADDRESS_SENTINEL)).toBe(false);
      let seenHttps: boolean | null = null;
      const protoCheckApp = new Hono();
      protoCheckApp.get("/proto", (context) => {
        seenHttps = isHttpsRequest(context, P2P_REMOTE_ADDRESS_SENTINEL);
        return context.text("ok");
      });
      await protoCheckApp.request("/proto", {
        headers: { "x-forwarded-proto": "https" },
      });
      expect(seenHttps).toBe(false);

      const directInternalApp = new Hono();
      directInternalApp.onError(createServerErrorHandler(testLogger));
      directInternalApp.use("*", async (context, next) => {
        context.set(
          TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY,
          P2P_REMOTE_ADDRESS_SENTINEL,
        );
        await resolveRequestAccess(
          context,
          {
            ...server.deps,
            isPluginCallerToken: () => false,
            requireSignIn: () => false,
          },
          P2P_REMOTE_ADDRESS_SENTINEL,
        );
        await next();
      });
      registerInternalHostRoutes(directInternalApp, server.deps);
      const defenseRes = await directInternalApp.request("/hosts/enroll-key", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostId: "host_p2p_defense" }),
      });
      expect(defenseRes.status).toBe(401);
      const defenseBody = (await defenseRes.json()) as { code: string };
      expect(defenseBody.code).toBe("local_token_required");
    } finally {
      await p2pIngress.close();
      await server.close();
    }
  });
});

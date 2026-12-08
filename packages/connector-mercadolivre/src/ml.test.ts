import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  buildAuthorizationUrl, createPkcePair, exchangeCode, refreshTokens, needsRefresh, InvalidGrantError, type MlAppConfig, type MlTokenSet,
} from "./oauth.js";
import { MlTokenManager, type MlTokenStore } from "./tokens.js";
import { parseMlNotification } from "./notifications.js";
import { MercadoLivreConnector, toCanonicalOrder } from "./client.js";
import type { LockRedis } from "@hub/core";

const cfg: MlAppConfig = {
  clientId: "123", clientSecret: "sec", redirectUri: "https://hub.test/oauth/mercadolivre/callback",
  authBase: "https://auth.mercadolivre.com.br", apiBase: "https://api.mercadolibre.com",
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("OAuth", () => {
  it("monta URL com PKCE S256 e state", () => {
    const { verifier, challenge } = createPkcePair();
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    const url = new URL(buildAuthorizationUrl(cfg, "st", challenge));
    expect(url.origin + url.pathname).toBe("https://auth.mercadolivre.com.br/authorization");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("st");
  });

  it("calcula expiração pelo expires_in da resposta", async () => {
    const fetchFn = (async () => json(200, { access_token: "A", refresh_token: "R", user_id: 9, scope: "offline_access read write", expires_in: 10800 })) as unknown as typeof fetch;
    const t = await exchangeCode(cfg, "code", "ver", fetchFn, 1_000);
    expect(t).toMatchObject({ accessToken: "A", refreshToken: "R", userId: "9", expiresAt: 1_000 + 10_800_000 });
    expect(needsRefresh(t, 1_000)).toBe(false);
    expect(needsRefresh(t, 1_000 + 10_800_000 - 60_000)).toBe(true);
  });

  it("converte invalid_grant em InvalidGrantError", async () => {
    const fetchFn = (async () => json(400, { error: "invalid_grant", message: "used" })) as unknown as typeof fetch;
    await expect(refreshTokens(cfg, "old", fetchFn)).rejects.toBeInstanceOf(InvalidGrantError);
  });

  it("exige offline_access", async () => {
    const fetchFn = (async () => json(200, { access_token: "A", user_id: 9, scope: "read", expires_in: 100 })) as unknown as typeof fetch;
    await expect(exchangeCode(cfg, "c", "v", fetchFn)).rejects.toThrow(/offline_access/);
  });
});

function memRedis(): LockRedis {
  const m = new Map<string, string>();
  return {
    async set(k, v) { if (m.has(k)) return null; m.set(k, v); return "OK"; },
    async eval(_s, _n, k, t) { if (k && m.get(k) === t) m.delete(k); return 1; },
  };
}

describe("MlTokenManager", () => {
  it("renova uma única vez mesmo com chamadas simultâneas", async () => {
    let saved: MlTokenSet = { accessToken: "old", refreshToken: "R1", userId: "9", scope: "", expiresAt: Date.now() + 60_000 };
    const store: MlTokenStore = {
      async load() { return saved; },
      async save(_id, t) { saved = t; },
      async markReauthorize() {},
    };
    let refreshCalls = 0;
    const fetchFn = (async () => {
      refreshCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return json(200, { access_token: "new", refresh_token: "R2", user_id: 9, scope: "offline_access", expires_in: 21600 });
    }) as unknown as typeof fetch;
    const mgr = new MlTokenManager(cfg, store, memRedis(), fetchFn);
    const tokens = await Promise.all([mgr.getAccessToken("c1"), mgr.getAccessToken("c1"), mgr.getAccessToken("c1")]);
    expect(refreshCalls).toBe(1);
    expect(tokens).toEqual(["new", "new", "new"]);
    expect(saved.refreshToken).toBe("R2");
  });

  it("marca a conexão para reautorizar quando o refresh é recusado", async () => {
    const reasons: string[] = [];
    const store: MlTokenStore = {
      async load() { return { accessToken: "a", refreshToken: "R", userId: "9", scope: "", expiresAt: 0 }; },
      async save() {},
      async markReauthorize(_id, r) { reasons.push(r); },
    };
    const fetchFn = (async () => json(400, { error: "invalid_grant" })) as unknown as typeof fetch;
    const mgr = new MlTokenManager(cfg, store, memRedis(), fetchFn);
    await expect(mgr.getAccessToken("c1")).rejects.toBeInstanceOf(InvalidGrantError);
    expect(reasons).toHaveLength(1);
  });
});

describe("notificações", () => {
  const known = (id: string) => id === "9";
  it("gera evento de pedido e chave de dedup estável", () => {
    const p = parseMlNotification({ _id: "abc", resource: "/orders/2000001234", user_id: 9, topic: "orders_v2", application_id: 123, attempts: 2 }, "123", known);
    expect(p.event).toEqual({ kind: "order.changed", externalId: "2000001234" });
    expect(p.dedupKey).toBe("ml:abc");
  });
  it("extrai o ID do anúncio em items_prices", () => {
    const p = parseMlNotification({ resource: "/items/MLB123/prices", user_id: 9, topic: "items_prices", application_id: "123" }, "123", known);
    expect(p.event).toEqual({ kind: "listing.changed", externalId: "MLB123" });
  });
  it("recusa outro app e vendedor desconhecido", () => {
    expect(() => parseMlNotification({ resource: "/orders/1", user_id: 9, topic: "orders_v2", application_id: 999 }, "123", known)).toThrow(/outro app/);
    expect(() => parseMlNotification({ resource: "/orders/1", user_id: 7, topic: "orders_v2", application_id: 123 }, "123", known)).toThrow(/não conectado/);
  });
});

describe("cliente Mercado Livre", () => {
  it("traduz pedido pago", () => {
    const o = toCanonicalOrder({
      id: 1, status: "paid", date_created: "2026-12-08T10:00:00Z", currency_id: "BRL", total_amount: 159.8,
      buyer: { id: 5, first_name: "Ana", last_name: "Silva" },
      order_items: [{ item: { id: "MLB1", title: "Camiseta", seller_sku: "CAM-AZ", variation_id: 77 }, quantity: 2, unit_price: 79.9, sale_fee: 10 }],
    });
    expect(o).toMatchObject({ status: "pago", channelFees: 20, customer: { name: "Ana Silva" } });
    expect(o.items[0]).toMatchObject({ skuCode: "CAM-AZ", externalVariationId: "77", quantity: 2 });
  });

  it("envia estoque na variação e renova o token após 401", async () => {
    const calls: { url: string; body?: string; auth?: string }[] = [];
    let status = 401;
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body as string, auth: (init.headers as Record<string, string>).Authorization });
      const s = status; status = 200;
      return json(s, {});
    }) as unknown as typeof fetch;
    let n = 0;
    const ml = new MercadoLivreConnector("https://api.mercadolibre.com", "9", async (o) => (o?.force ? `T${++n}` : `T${n}`), fetchFn);
    await ml.pushStock({ listingId: "MLB1", variationId: "77" }, 3);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.auth).toBe("Bearer T1");
    expect(JSON.parse(calls[1]!.body!)).toEqual({ variations: [{ id: 77, available_quantity: 3 }] });
  });

  it("429 vira erro de retry", async () => {
    const fetchFn = (async () => json(429, {})) as unknown as typeof fetch;
    const ml = new MercadoLivreConnector("https://api.mercadolibre.com", "9", async () => "T", fetchFn);
    await expect(ml.pushPrice({ listingId: "MLB1" }, 10)).rejects.toMatchObject({ name: "RetryableError" });
  });
});

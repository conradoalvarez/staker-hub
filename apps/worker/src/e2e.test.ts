/**
 * Teste de ponta a ponta com Postgres e Redis reais e APIs externas simuladas.
 * Roda só quando E2E_DATABASE_URL e E2E_REDIS_URL estão definidas (ver README).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { sql, eq } from "drizzle-orm";
import { createDb, schema, type Db } from "@hub/core/db";
import { createRedis, JobBus } from "@hub/jobs";
import { Connections, loadConfig, type Config } from "@hub/services";
import { buildApp } from "../../api/src/app.js";
import { createHandlers } from "./handlers.js";

const DB_URL = process.env.E2E_DATABASE_URL;
const REDIS_URL = process.env.E2E_REDIS_URL;
const run = DB_URL && REDIS_URL ? describe : describe.skip;

type Call = { method: string; url: string; body?: unknown };

run("fluxo Woo -> HUB -> Mercado Livre", () => {
  const calls: Call[] = [];
  let mlOrderStatus = "paid";
  const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });

  // Simula a loja Woo e a API do ML.
  const fakeFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const u = new URL(url);

    if (u.host === "loja.test") {
      const path = u.pathname.replace("/wp-json/wc/v3/", "");
      if (path === "webhooks" && method === "GET") return json([]);
      if (path === "webhooks" && method === "POST") return json({ id: 1 });
      if (path === "products") {
        return json(
          [{
            id: 10, name: "Camiseta", type: "variable", status: "publish", sku: "CAM", description: "", regular_price: "",
            sale_price: "", price: "", manage_stock: false, stock_quantity: null, weight: "", dimensions: { length: "", width: "", height: "" },
            categories: [{ id: 1, name: "Roupas" }], images: [], attributes: [{ name: "Cor", options: ["Azul"] }], date_modified_gmt: "2026-12-08T10:00:00",
          }],
          200,
          { "x-wp-totalpages": "1" },
        );
      }
      if (path === "products/10/variations") {
        return json(
          [{
            id: 11, status: "publish", sku: "CAM-AZ", regular_price: "100.00", sale_price: "", price: "100.00", manage_stock: true,
            stock_quantity: 7, weight: "0.3", dimensions: { length: "", width: "", height: "" }, images: [],
            attributes: [{ name: "Cor", option: "Azul" }], date_modified_gmt: "2026-12-08T10:00:00",
          }],
          200,
          { "x-wp-totalpages": "1" },
        );
      }
      if (path === "orders" && method === "POST") return json({ id: 5001 });
      if (path === "orders/5001" && method === "PUT") return json({ id: 5001 });
    }

    if (u.host === "api.ml.test") {
      if (u.pathname === "/users/999/items/search") return json({ results: ["MLB777"] });
      if (u.pathname === "/items" && method === "GET") {
        return json([{ code: 200, body: { id: "MLB777", variations: [{ id: 55, seller_custom_field: "CAM-AZ" }] } }]);
      }
      if (u.pathname === "/items/MLB777" && method === "PUT") return json({ id: "MLB777" });
      if (u.pathname === "/orders/2000001") {
        return json({
          id: 2000001, status: mlOrderStatus, date_created: "2026-12-08T12:00:00Z", currency_id: "BRL", total_amount: 200,
          buyer: { id: 1, first_name: "Ana", last_name: "Silva" },
          order_items: [{ item: { id: "MLB777", title: "Camiseta Azul", seller_sku: "CAM-AZ", variation_id: 55 }, quantity: 2, unit_price: 100, sale_fee: 12 }],
        });
      }
    }
    return json({ error: `rota não simulada: ${method} ${url}` }, 404);
  });

  let cfg: Config, db: Db, redis: ReturnType<typeof createRedis>, bus: JobBus;
  let app: ReturnType<typeof buildApp>;
  let handlers: ReturnType<typeof createHandlers>;
  let tenantId: string, wooId: string, mlId: string;
  const admin = { authorization: "Bearer " + "t".repeat(32) };

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    vi.stubGlobal("fetch", fakeFetch);
    cfg = loadConfig({
      DATABASE_URL: DB_URL, REDIS_URL, HUB_MASTER_KEY: randomBytes(32).toString("base64"), PUBLIC_API_URL: "https://hub.test",
      ML_CLIENT_ID: "123", ML_CLIENT_SECRET: "s", ML_API_BASE: "https://api.ml.test", ADMIN_TOKEN: "t".repeat(32),
    });
    db = createDb(cfg.DATABASE_URL);
    await db.execute(sql`truncate tenant, connection, product, sku, inventory, price, price_rule, customer, "order", order_item, external_ref, channel_listing, inbound_event, sync_log cascade`);
    redis = createRedis(cfg.REDIS_URL);
    await redis.flushdb();
    bus = new JobBus(redis);
    app = buildApp({ cfg, db, bus, redis, fetchFn: fakeFetch as unknown as typeof fetch });
    handlers = createHandlers({ cfg, db, bus, connections: new Connections(db, cfg, redis), fetchFn: fakeFetch as unknown as typeof fetch });
  });

  afterAll(async () => {
    await app?.close();
    await bus?.close();
    redis?.disconnect();
    vi.unstubAllGlobals();
  });

  it("recusa rotas de admin sem token", async () => {
    const r = await app.inject({ method: "POST", url: "/admin/tenants", payload: { name: "x" } });
    expect(r.statusCode).toBe(401);
  });

  it("conecta a loja e importa o catálogo", async () => {
    const t = await app.inject({ method: "POST", url: "/admin/tenants", headers: admin, payload: { name: "Staker" } });
    tenantId = t.json().id;
    const c = await app.inject({
      method: "POST", url: "/admin/connections/woocommerce", headers: admin,
      payload: { tenantId, baseUrl: "https://loja.test", consumerKey: "ck_x", consumerSecret: "cs_y" },
    });
    expect(c.statusCode).toBe(200);
    wooId = c.json().connectionId;
    expect(c.json().webhooks.created).toHaveLength(4);

    // Credenciais nunca saem em texto puro.
    const list = await app.inject({ method: "GET", url: "/admin/connections", headers: admin });
    expect(JSON.stringify(list.json())).not.toContain("cs_y");

    await handlers.maintenance({ task: "reconcile-woo", connectionId: wooId });
    const skus = await db.select().from(schema.sku);
    expect(skus.map((s) => s.code)).toEqual(["CAM-AZ"]);
    const inv = await db.select().from(schema.inventory);
    expect(inv[0]?.available).toBe(7);
  });

  it("vincula o anúncio existente do ML pelo SKU e envia estoque e preço", async () => {
    const conns = new Connections(db, cfg, redis);
    const ml = await conns.upsertMl(tenantId, { accessToken: "AT", refreshToken: "RT", userId: "999", scope: "offline_access", expiresAt: Date.now() + 6 * 3600_000 }, "ML Staker");
    mlId = ml.id;
    await db.insert(schema.priceRule).values({ tenantId, connectionId: mlId, markupPercent: "12", roundingEnding: "0.90" });
    await db.update(schema.connection).set({ settings: { stock: { safetyStock: 2 } } }).where(eq(schema.connection.id, mlId));

    const [s] = await db.select().from(schema.sku);
    const linked = await handlers.catalog({ connectionId: mlId, skuId: s!.id, action: "link-by-sku" });
    expect(linked).toMatchObject({ linked: true, listingId: "MLB777", variationId: "55" });

    await handlers.stock({ connectionId: mlId, skuId: s!.id });
    await handlers.price({ connectionId: mlId, skuId: s!.id });
    const puts = calls.filter((c) => c.method === "PUT" && c.url.endsWith("/items/MLB777"));
    expect(puts[0]?.body).toEqual({ variations: [{ id: 55, available_quantity: 5 }] }); // 7 - 2 de segurança
    expect(puts[1]?.body).toEqual({ variations: [{ id: 55, price: 112.9 }] }); // 100 + 12% -> ,90
  });

  it("pedido pago no ML vira pedido no Woo, uma vez só", async () => {
    const notif = { _id: "n1", resource: "/orders/2000001", user_id: 999, topic: "orders_v2", application_id: 123, attempts: 1 };
    const r1 = await app.inject({ method: "POST", url: "/webhooks/mercadolivre", payload: notif });
    const r2 = await app.inject({ method: "POST", url: "/webhooks/mercadolivre", payload: { ...notif, attempts: 2 } });
    expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
    const events = await db.select().from(schema.inboundEvent);
    expect(events).toHaveLength(1); // reenvio deduplicado

    const out = await handlers.inbound({ inboundEventId: events[0]!.id });
    expect(out).toMatchObject({ status: "pago", wentPaid: true });
    const [order] = await db.select().from(schema.order);

    const pushed = await handlers.orders({ orderId: order!.id, action: "push-to-source" });
    expect(pushed).toEqual({ wooOrderId: "5001" });
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/wc/v3/orders"));
    expect(post?.body).toMatchObject({
      status: "processing", set_paid: true,
      line_items: [{ product_id: 10, variation_id: 11, quantity: 2, total: "200.00" }],
    });

    const again = await handlers.orders({ orderId: order!.id, action: "push-to-source" });
    expect(again).toMatchObject({ skipped: "pedido já existe no Woo" });
  });

  it("cancelamento no ML cancela no Woo", async () => {
    mlOrderStatus = "cancelled";
    await app.inject({ method: "POST", url: "/webhooks/mercadolivre", payload: { _id: "n2", resource: "/orders/2000001", user_id: 999, topic: "orders_v2", application_id: 123 } });
    const ev = (await db.select().from(schema.inboundEvent)).find((e) => e.dedupKey === "ml:n2")!;
    const out = await handlers.inbound({ inboundEventId: ev.id });
    expect(out).toMatchObject({ status: "cancelado", wentCancelled: true });
    const [order] = await db.select().from(schema.order);
    await handlers.orders({ orderId: order!.id, action: "update-source-status" });
    const put = calls.find((c) => c.method === "PUT" && c.url.endsWith("/orders/5001"));
    expect(put?.body).toEqual({ status: "cancelled" });
  });

  it("ignora notificação de vendedor desconhecido sem gravar", async () => {
    const r = await app.inject({ method: "POST", url: "/webhooks/mercadolivre", payload: { _id: "x", resource: "/orders/1", user_id: 1, topic: "orders_v2", application_id: 123 } });
    expect(r.statusCode).toBe(200);
    const events = await db.select().from(schema.inboundEvent);
    expect(events.some((e) => e.dedupKey === "ml:x")).toBe(false);
  });
});

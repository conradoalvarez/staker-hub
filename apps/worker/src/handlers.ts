import { and, eq, sql, lte } from "drizzle-orm";
import { applyPriceRule, channelStock, pickRule, ActionRequiredError, type ChannelStockSettings } from "@hub/core";
import { schema, type Db } from "@hub/core/db";
import type { JobBus, JobPayloads } from "@hub/jobs";
import { Connections, recordInbound, type Config, type WooStoredCredentials } from "@hub/services";
import { ensureWooWebhooks } from "@hub/connector-woocommerce";
import { parseMlNotification } from "@hub/connector-mercadolivre";
import {
  upsertSourceProduct,
  upsertChannelOrder,
  loadCanonicalOrder,
  listingsForSku,
  effectivePrice,
  findInternalId,
  saveRef,
  type SkuChange,
} from "./repo.js";

const { inboundEvent, inventory, price, priceRule, channelListing, connection, externalRef } = schema;

export interface HandlerDeps {
  cfg: Config;
  db: Db;
  bus: JobBus;
  connections: Connections;
  fetchFn?: typeof fetch;
}

/** Retorno de cada handler: vai para o sync_log como "output". */
type Out = Record<string, unknown>;

export function createHandlers(deps: HandlerDeps) {
  const { db, bus, connections, cfg } = deps;
  const fetchFn = deps.fetchFn ?? fetch;

  /** Agenda envio de estoque/preço para todos os anúncios dos SKUs que mudaram. */
  async function fanOut(changes: SkuChange[]) {
    let jobs = 0;
    for (const c of changes) {
      if (!c.stockChanged && !c.priceChanged) continue;
      for (const { listing } of await listingsForSku(db, c.skuId)) {
        if (c.stockChanged) { await bus.enqueue("stock", { connectionId: listing.connectionId, skuId: c.skuId }); jobs++; }
        if (c.priceChanged) { await bus.enqueue("price", { connectionId: listing.connectionId, skuId: c.skuId }); jobs++; }
      }
    }
    return jobs;
  }

  async function syncWooProduct(connId: string, tenantId: string, externalId: string): Promise<Out> {
    const conn = await connections.get(connId);
    const woo = await connections.woo(conn);
    const p = await woo.getProduct(externalId);
    if (!p) return deleteWooProduct(connId, externalId);
    const changes = await upsertSourceProduct(db, tenantId, connId, p);
    return { skus: changes.length, jobs: await fanOut(changes) };
  }

  /** Produto apagado na loja: zera o estoque nos canais (não apaga o anúncio). */
  async function deleteWooProduct(connId: string, externalId: string): Promise<Out> {
    const productId = await findInternalId(db, connId, "product", externalId);
    if (!productId) return { ignored: "produto desconhecido" };
    const skus = await db.select({ id: schema.sku.id }).from(schema.sku).where(eq(schema.sku.productId, productId));
    for (const s of skus) {
      await db.update(inventory).set({ available: 0, updatedAt: sql`now()` }).where(eq(inventory.skuId, s.id));
    }
    await db.update(schema.product).set({ active: false }).where(eq(schema.product.id, productId));
    return { zeroed: skus.length, jobs: await fanOut(skus.map((s) => ({ skuId: s.id, stockChanged: true, priceChanged: false }))) };
  }

  return {
    async inbound({ inboundEventId }: JobPayloads["inbound"]): Promise<Out> {
      const ev = await db.query.inboundEvent.findFirst({ where: eq(inboundEvent.id, inboundEventId) });
      if (!ev || !ev.connectionId) return { ignored: "evento sem conexão" };
      const conn = await connections.get(ev.connectionId);
      let out: Out;

      if (ev.source === "woocommerce") {
        const id = String((ev.payload as { id?: number }).id ?? "");
        out = ev.topic === "product.deleted" ? await deleteWooProduct(conn.id, id) : await syncWooProduct(conn.id, conn.tenantId, id);
      } else if (ev.topic === "orders_v2") {
        const ml = await connections.mercadoLivre(conn);
        const orderId = ev.resource.split("/").filter(Boolean).pop()!;
        const canonical = await ml.fetchOrder(orderId);
        const r = await upsertChannelOrder(db, conn.tenantId, conn.id, canonical);
        const wentPaid = r.status === "pago" && r.previousStatus !== "pago";
        const wentCancelled = r.status === "cancelado" && r.previousStatus !== null && r.previousStatus !== "cancelado";
        if (wentPaid) await bus.enqueue("orders", { orderId: r.orderId, action: "push-to-source" });
        if (wentCancelled) await bus.enqueue("orders", { orderId: r.orderId, action: "update-source-status" });
        out = { order: r.orderId, status: r.status, wentPaid, wentCancelled };
      } else {
        // items / items_prices / shipments: a origem é a fonte da verdade no MVP; só registramos.
        out = { ignored: `tópico ${ev.topic} só registrado no MVP` };
      }
      await db.update(inboundEvent).set({ processedAt: sql`now()` }).where(eq(inboundEvent.id, ev.id));
      return out;
    },

    async orders({ orderId, action }: JobPayloads["orders"]): Promise<Out> {
      const { row, canonical } = await loadCanonicalOrder(db, orderId);
      const [source] = await connections.byTenant(row.tenantId, "woocommerce");
      if (!source) throw new ActionRequiredError("Loja sem conexão WooCommerce ativa para receber o pedido");
      const woo = await connections.woo(source);
      const existingWooId = await db.query.externalRef.findFirst({
        where: and(eq(externalRef.connectionId, source.id), eq(externalRef.entity, "order"), eq(externalRef.internalId, orderId)),
      });

      if (action === "push-to-source") {
        if (existingWooId) return { skipped: "pedido já existe no Woo", wooOrderId: existingWooId.externalId };
        // Pedido criado como pago: o próprio Woo baixa o estoque, e o webhook product.updated
        // que ele dispara faz o HUB propagar o novo saldo para os canais (premissa P3).
        const { externalId } = await woo.upsertOrder(canonical, "mercadolivre");
        await saveRef(db, row.tenantId, source.id, "order", orderId, externalId, null);
        return { wooOrderId: externalId };
      }
      if (!existingWooId) return { skipped: "pedido ainda não foi criado no Woo" };
      await woo.updateOrderStatus(existingWooId.externalId, row.status);
      return { wooOrderId: existingWooId.externalId, status: row.status };
    },

    async stock({ connectionId, skuId }: JobPayloads["stock"]): Promise<Out> {
      const conn = await connections.get(connectionId);
      const listing = await db.query.channelListing.findFirst({
        where: and(eq(channelListing.skuId, skuId), eq(channelListing.connectionId, connectionId)),
      });
      if (!listing?.listingId) return { skipped: "SKU sem anúncio vinculado" };
      const rows = await db.select().from(inventory).where(eq(inventory.skuId, skuId));
      const available = rows.reduce((s, r) => s + r.available, 0);
      const reserved = rows.reduce((s, r) => s + r.reserved, 0);
      const qty = channelStock(available, reserved, (conn.settings as { stock?: ChannelStockSettings }).stock);
      const ml = await connections.mercadoLivre(conn);
      await ml.pushStock({ listingId: listing.listingId, variationId: listing.variationId }, qty);
      await db.update(channelListing).set({ lastSyncedAt: sql`now()`, lastError: null }).where(eq(channelListing.id, listing.id));

      // Se o estoque mudou enquanto enviávamos, agenda mais um envio com o valor novo.
      const after = (await db.select().from(inventory).where(eq(inventory.skuId, skuId))).reduce((s, r) => s + r.available - r.reserved, 0);
      if (after !== available - reserved) {
        await bus.queue("stock").add("stock", { connectionId, skuId }, { jobId: `stock_${connectionId}_${skuId}_${Date.now()}` });
      }
      return { listingId: listing.listingId, quantity: qty };
    },

    async price({ connectionId, skuId }: JobPayloads["price"]): Promise<Out> {
      const conn = await connections.get(connectionId);
      const listing = await db.query.channelListing.findFirst({
        where: and(eq(channelListing.skuId, skuId), eq(channelListing.connectionId, connectionId)),
      });
      if (!listing?.listingId) return { skipped: "SKU sem anúncio vinculado" };
      const base = await db.query.price.findFirst({ where: and(eq(price.skuId, skuId), eq(price.list, "base")) });
      if (!base) throw new ActionRequiredError(`SKU ${skuId} sem preço base`);
      const rules = await db.select().from(priceRule).where(eq(priceRule.connectionId, connectionId));
      const rule = pickRule(rules, skuId);
      const amount = applyPriceRule(effectivePrice(base), rule && {
        markupPercent: Number(rule.markupPercent),
        fixedAmount: Number(rule.fixedAmount),
        roundingEnding: rule.roundingEnding != null ? Number(rule.roundingEnding) : null,
        minAmount: rule.minAmount != null ? Number(rule.minAmount) : null,
      });
      const ml = await connections.mercadoLivre(conn);
      await ml.pushPrice({ listingId: listing.listingId, variationId: listing.variationId }, amount);
      await db.update(channelListing).set({ lastSyncedAt: sql`now()`, lastError: null }).where(eq(channelListing.id, listing.id));
      return { listingId: listing.listingId, amount };
    },

    async catalog({ connectionId, skuId }: JobPayloads["catalog"]): Promise<Out> {
      const conn = await connections.get(connectionId);
      const s = await db.query.sku.findFirst({ where: eq(schema.sku.id, skuId) });
      if (!s) return { skipped: "SKU não existe" };
      const ml = await connections.mercadoLivre(conn);
      const found = await ml.findListingsBySellerSku(s.code);
      if (found.length === 0) return { linked: false };
      if (found.length > 1) {
        throw new ActionRequiredError(`SKU ${s.code} aparece em ${found.length} anúncios; escolha qual vincular`, found);
      }
      const ref = found[0]!;
      await db
        .insert(channelListing)
        .values({ tenantId: conn.tenantId, skuId, connectionId, listingId: ref.listingId, variationId: ref.variationId ?? null, status: "vinculado" })
        .onConflictDoUpdate({
          target: [channelListing.skuId, channelListing.connectionId],
          set: { listingId: ref.listingId, variationId: ref.variationId ?? null, status: "vinculado", updatedAt: sql`now()` },
        });
      await bus.enqueue("stock", { connectionId, skuId });
      await bus.enqueue("price", { connectionId, skuId });
      return { linked: true, ...ref };
    },

    async maintenance({ task, connectionId }: JobPayloads["maintenance"]): Promise<Out> {
      if (task === "refresh-tokens") {
        // Renova antes de expirar, fora do caminho das requisições.
        const soon = new Date(Date.now() + 60 * 60 * 1000);
        const due = await db
          .select()
          .from(connection)
          .where(and(eq(connection.type, "mercadolivre"), eq(connection.status, "ativa"), lte(connection.accessTokenExpiresAt, soon)));
        const mgr = connections.mlTokenManager();
        let refreshed = 0;
        for (const c of due) {
          await mgr.getAccessToken(c.id).then(() => refreshed++).catch(() => undefined);
        }
        return { due: due.length, refreshed };
      }

      if (task === "reconcile-woo") {
        const conns = connectionId
          ? [await connections.get(connectionId)]
          : await db.select().from(connection).where(and(eq(connection.type, "woocommerce"), eq(connection.status, "ativa")));
        const out: Out = {};
        for (const conn of conns) {
          const settings = conn.settings as { lastReconciledAt?: string };
          const startedAt = new Date().toISOString().slice(0, 19);
          const woo = await connections.woo(conn);
          let page = 1, products = 0, jobs = 0;
          for (;;) {
            const { items, hasMore } = await woo.listProducts(page, settings.lastReconciledAt);
            for (const p of items) {
              jobs += await fanOut(await upsertSourceProduct(db, conn.tenantId, conn.id, p));
              products++;
            }
            if (!hasMore) break;
            page++;
          }
          // Webhooks do Woo podem ser desativados após falhas seguidas: reativa.
          const creds = connections.credentials<WooStoredCredentials>(conn);
          const hooks = await ensureWooWebhooks(creds, `${cfg.PUBLIC_API_URL.replace(/\/$/, "")}/webhooks/woocommerce/${conn.id}`, creds.webhookSecret, fetchFn);
          await db
            .update(connection)
            .set({ settings: sql`${connection.settings} || ${JSON.stringify({ lastReconciledAt: startedAt })}::jsonb` })
            .where(eq(connection.id, conn.id));
          out[conn.id] = { products, jobs, webhooks: hooks };
        }
        return out;
      }

      if (task === "ml-missed-feeds") {
        // Avisos que o ML não conseguiu entregar ficam em /missed_feeds.
        const [conn] = await db.select().from(connection).where(and(eq(connection.type, "mercadolivre"), eq(connection.status, "ativa"))).limit(1);
        if (!conn) return { skipped: "sem conexão do ML" };
        const token = await connections.mlTokenManager().getAccessToken(conn.id);
        const res = await fetchFn(`${cfg.ML_API_BASE}/missed_feeds?app_id=${cfg.ML_CLIENT_ID}&limit=100`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`missed_feeds HTTP ${res.status}`);
        const data = (await res.json()) as { messages?: unknown[] };
        let recorded = 0;
        for (const m of data.messages ?? []) {
          const userId = String((m as { user_id?: unknown }).user_id ?? "");
          const target = await connections.mlByUserId(userId);
          if (!target) continue;
          try {
            const parsed = parseMlNotification(m, cfg.ML_CLIENT_ID, () => true);
            if (await recordInbound(db, bus, "mercadolivre", target.id, parsed, m)) recorded++;
          } catch {
            /* formato inesperado: ignora */
          }
        }
        return { messages: data.messages?.length ?? 0, recorded };
      }
      return {};
    },
  };
}

export type Handlers = ReturnType<typeof createHandlers>;

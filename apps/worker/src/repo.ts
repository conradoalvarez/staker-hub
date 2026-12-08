import { and, eq, isNull, sql } from "drizzle-orm";
import type { CanonicalOrder, CanonicalProduct } from "@hub/core";
import { schema, type Db } from "@hub/core/db";

const { product, sku, inventory, price, externalRef, order, orderItem, channelListing, connection } = schema;

export interface SkuChange {
  skuId: string;
  stockChanged: boolean;
  priceChanged: boolean;
}

async function findRef(db: Db, connectionId: string, entity: string, externalId: string, externalSubId: string | null) {
  return db.query.externalRef.findFirst({
    where: and(
      eq(externalRef.connectionId, connectionId),
      eq(externalRef.entity, entity),
      eq(externalRef.externalId, externalId),
      externalSubId === null ? isNull(externalRef.externalSubId) : eq(externalRef.externalSubId, externalSubId),
    ),
  });
}

async function saveRef(db: Db, tenantId: string, connectionId: string, entity: string, internalId: string, externalId: string, externalSubId: string | null) {
  const existing = await findRef(db, connectionId, entity, externalId, externalSubId);
  if (existing) {
    if (existing.internalId !== internalId) {
      await db.update(externalRef).set({ internalId, updatedAt: sql`now()` }).where(eq(externalRef.id, existing.id));
    }
    return;
  }
  await db.insert(externalRef).values({ tenantId, connectionId, entity, internalId, externalId, externalSubId });
}

export async function findInternalId(db: Db, connectionId: string, entity: string, externalId: string) {
  const ref = await db.query.externalRef.findFirst({
    where: and(eq(externalRef.connectionId, connectionId), eq(externalRef.entity, entity), eq(externalRef.externalId, externalId)),
  });
  return ref?.internalId ?? null;
}

/** Preço efetivo: o promocional vale quando existe e está dentro da vigência (premissa P7). */
export function effectivePrice(p: { amount: string; saleAmount: string | null; saleStartsAt: Date | null; saleEndsAt: Date | null }, now = new Date()): number {
  const sale = p.saleAmount != null ? Number(p.saleAmount) : null;
  const inWindow = (!p.saleStartsAt || p.saleStartsAt <= now) && (!p.saleEndsAt || p.saleEndsAt >= now);
  return sale != null && sale > 0 && inWindow ? sale : Number(p.amount);
}

/**
 * Grava um produto vindo da origem no modelo canônico e diz quais SKUs
 * mudaram de estoque ou preço (só esses geram envio aos canais).
 */
export async function upsertSourceProduct(db: Db, tenantId: string, connectionId: string, p: CanonicalProduct): Promise<SkuChange[]> {
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const fields = {
      title: p.title,
      description: p.description ?? null,
      brand: p.brand ?? null,
      category: p.category ?? null,
      attributes: p.attributes,
      images: p.images,
      active: p.active,
    };
    let productId = (await findRef(t, connectionId, "product", p.externalId, null))?.internalId;
    if (productId) {
      await tx.update(product).set({ ...fields, updatedAt: sql`now()` }).where(eq(product.id, productId));
    } else {
      const [row] = await tx.insert(product).values({ tenantId, ...fields }).returning({ id: product.id });
      productId = row!.id;
      await saveRef(t, tenantId, connectionId, "product", productId, p.externalId, null);
    }

    const changes: SkuChange[] = [];
    for (const s of p.skus) {
      const skuFields = {
        productId,
        gtin: s.gtin ?? null,
        variationAttributes: s.variationAttributes,
        weightGrams: s.weightGrams ?? null,
        dimensionsCm: s.dimensionsCm ?? null,
      };
      const [skuRow] = await tx
        .insert(sku)
        .values({ tenantId, code: s.code, ...skuFields })
        .onConflictDoUpdate({ target: [sku.tenantId, sku.code], set: { ...skuFields, updatedAt: sql`now()` } })
        .returning({ id: sku.id });
      const skuId = skuRow!.id;
      await saveRef(t, tenantId, connectionId, "sku", skuId, s.externalId, s.externalParentId ?? null);

      let stockChanged = false;
      if (s.stock !== null) {
        const current = await tx.query.inventory.findFirst({ where: and(eq(inventory.skuId, skuId), eq(inventory.location, "principal")) });
        if (!current || current.available !== s.stock) {
          stockChanged = true;
          await tx
            .insert(inventory)
            .values({ tenantId, skuId, available: s.stock })
            .onConflictDoUpdate({ target: [inventory.skuId, inventory.location], set: { available: s.stock, updatedAt: sql`now()` } });
        }
      }

      const amount = s.price.toFixed(2);
      const saleAmount = s.salePrice != null ? s.salePrice.toFixed(2) : null;
      const currentPrice = await tx.query.price.findFirst({ where: and(eq(price.skuId, skuId), eq(price.list, "base")) });
      const priceChanged =
        !currentPrice || Number(currentPrice.amount) !== Number(amount) || (currentPrice.saleAmount ?? null) !== saleAmount;
      if (priceChanged) {
        await tx
          .insert(price)
          .values({ tenantId, skuId, list: "base", amount, saleAmount })
          .onConflictDoUpdate({ target: [price.skuId, price.list], set: { amount, saleAmount, updatedAt: sql`now()` } });
      }
      changes.push({ skuId, stockChanged, priceChanged });
    }
    return changes;
  });
}

/** Anúncios vinculados de um SKU, em conexões de canal ativas. */
export async function listingsForSku(db: Db, skuId: string) {
  return db
    .select({ listing: channelListing, connectionStatus: connection.status })
    .from(channelListing)
    .innerJoin(connection, eq(connection.id, channelListing.connectionId))
    .where(and(eq(channelListing.skuId, skuId), eq(connection.status, "ativa")));
}

export interface UpsertOrderResult {
  orderId: string;
  isNew: boolean;
  previousStatus: CanonicalOrder["status"] | null;
  status: CanonicalOrder["status"];
}

/** Grava o pedido do canal. Idempotente por (conexão, ID externo). */
export async function upsertChannelOrder(db: Db, tenantId: string, connectionId: string, o: CanonicalOrder): Promise<UpsertOrderResult> {
  return db.transaction(async (tx) => {
    const existing = await tx.query.order.findFirst({
      where: and(eq(order.connectionId, connectionId), eq(order.externalId, o.externalId)),
    });
    const fields = {
      status: o.status,
      itemsTotal: o.itemsTotal.toFixed(2),
      shippingTotal: o.shippingTotal.toFixed(2),
      channelFees: o.channelFees.toFixed(2),
      currency: o.currency,
      placedAt: new Date(o.placedAt),
      raw: o.raw as object,
    };
    if (existing) {
      await tx.update(order).set({ ...fields, updatedAt: sql`now()` }).where(eq(order.id, existing.id));
      return { orderId: existing.id, isNew: false, previousStatus: existing.status, status: o.status };
    }
    const [row] = await tx.insert(order).values({ tenantId, connectionId, externalId: o.externalId, ...fields }).returning({ id: order.id });
    for (const item of o.items) {
      const skuRow = item.skuCode
        ? await tx.query.sku.findFirst({ where: and(eq(sku.tenantId, tenantId), eq(sku.code, item.skuCode)) })
        : undefined;
      await tx.insert(orderItem).values({
        orderId: row!.id,
        skuId: skuRow?.id ?? null,
        externalItemId: item.externalItemId,
        title: item.title,
        quantity: item.quantity,
        unitPrice: item.unitPrice.toFixed(2),
      });
    }
    return { orderId: row!.id, isNew: true, previousStatus: null, status: o.status };
  });
}

/** Reconstrói o pedido canônico a partir do banco (para enviar à origem). */
export async function loadCanonicalOrder(db: Db, orderId: string): Promise<{ row: typeof order.$inferSelect; canonical: CanonicalOrder }> {
  const row = await db.query.order.findFirst({ where: eq(order.id, orderId) });
  if (!row) throw new Error(`Pedido ${orderId} não existe`);
  const items = await db
    .select({ item: orderItem, code: sku.code })
    .from(orderItem)
    .leftJoin(sku, eq(sku.id, orderItem.skuId))
    .where(eq(orderItem.orderId, orderId));
  const raw = row.raw as { buyer?: { first_name?: string; last_name?: string; nickname?: string } } | null;
  return {
    row,
    canonical: {
      externalId: row.externalId,
      status: row.status,
      placedAt: row.placedAt.toISOString(),
      currency: row.currency,
      itemsTotal: Number(row.itemsTotal),
      shippingTotal: Number(row.shippingTotal),
      channelFees: Number(row.channelFees),
      customer: {
        name: [raw?.buyer?.first_name, raw?.buyer?.last_name].filter(Boolean).join(" ") || raw?.buyer?.nickname,
      },
      items: items.map(({ item, code }) => ({
        externalItemId: item.externalItemId ?? "",
        skuCode: code ?? null,
        title: item.title,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
      })),
      raw: row.raw,
    },
  };
}

export { saveRef };

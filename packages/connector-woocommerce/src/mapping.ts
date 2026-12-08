import type { CanonicalOrderStatus, CanonicalProduct, CanonicalSku } from "@hub/core";

/** Campos do Woo REST v3 que o HUB usa. */
export interface WooProduct {
  id: number;
  name: string;
  type: "simple" | "variable" | "grouped" | "external";
  status: string;
  sku: string;
  description: string;
  regular_price: string;
  sale_price: string;
  price: string;
  manage_stock: boolean;
  stock_quantity: number | null;
  weight: string;
  dimensions: { length: string; width: string; height: string };
  categories: { id: number; name: string }[];
  images: { src: string }[];
  attributes: { name: string; options?: string[]; option?: string }[];
  meta_data?: { key: string; value: unknown }[];
  global_unique_id?: string;
  date_modified_gmt: string;
}

export interface WooVariation extends Omit<WooProduct, "name" | "type" | "categories" | "description"> {
  attributes: { name: string; option: string }[];
}

const num = (v: string | undefined | null): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const dims = (d: WooProduct["dimensions"]) => {
  const l = num(d.length), w = num(d.width), h = num(d.height);
  return l && w && h ? { length: l, width: w, height: h } : null;
};

/** Woo guarda peso na unidade configurada na loja; o HUB assume kg (premissa P4). */
const grams = (w: string) => {
  const kg = num(w);
  return kg == null ? null : Math.round(kg * 1000);
};

const gtinOf = (p: Pick<WooProduct, "global_unique_id" | "meta_data">): string | null => {
  if (p.global_unique_id) return p.global_unique_id;
  const meta = p.meta_data?.find((m) => ["_gtin", "_ean", "gtin", "ean"].includes(m.key));
  return meta && typeof meta.value === "string" && meta.value ? meta.value : null;
};

function toSku(v: WooVariation | WooProduct, parentId?: number): CanonicalSku | null {
  if (!v.sku) return null; // Sem SKU não há como casar com o canal (premissa P2).
  const variationAttributes: Record<string, string> = {};
  for (const a of v.attributes) if ("option" in a && a.option) variationAttributes[a.name] = a.option;
  return {
    code: v.sku.trim(),
    externalId: String(v.id),
    externalParentId: parentId ? String(parentId) : undefined,
    gtin: gtinOf(v),
    variationAttributes,
    price: num(v.regular_price) ?? num(v.price) ?? 0,
    salePrice: num(v.sale_price),
    stock: v.manage_stock ? (v.stock_quantity ?? 0) : null,
    weightGrams: grams(v.weight),
    dimensionsCm: dims(v.dimensions),
  };
}

export function toCanonicalProduct(p: WooProduct, variations: WooVariation[] = []): CanonicalProduct {
  const attributes: Record<string, string> = {};
  for (const a of p.attributes) if (a.options?.length) attributes[a.name] = a.options.join(", ");
  const skus =
    p.type === "variable"
      ? variations.map((v) => toSku(v, p.id)).filter((s): s is CanonicalSku => s !== null)
      : [toSku(p)].filter((s): s is CanonicalSku => s !== null);
  return {
    externalId: String(p.id),
    title: p.name,
    description: p.description,
    category: p.categories[0]?.name ?? null,
    images: p.images.map((i) => i.src),
    attributes,
    active: p.status === "publish",
    modifiedAt: p.date_modified_gmt,
    skus,
  };
}

/** Status canônico -> status de pedido do Woo. */
export function toWooOrderStatus(s: CanonicalOrderStatus): string {
  switch (s) {
    case "pendente": return "pending";
    case "pago": return "processing";
    case "faturado": return "processing";
    case "enviado": return "completed";
    case "entregue": return "completed";
    case "cancelado": return "cancelled";
  }
}

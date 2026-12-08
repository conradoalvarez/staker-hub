/** Tipos do modelo canônico trocados entre conectores e núcleo (sem IDs internos). */

export type CanonicalOrderStatus = "pendente" | "pago" | "faturado" | "enviado" | "entregue" | "cancelado";

export interface CanonicalSku {
  code: string;
  externalId: string;
  externalParentId?: string;
  gtin?: string | null;
  variationAttributes: Record<string, string>;
  price: number;
  salePrice?: number | null;
  stock: number | null; // null = origem não gerencia estoque deste SKU
  weightGrams?: number | null;
  dimensionsCm?: { length: number; width: number; height: number } | null;
}

export interface CanonicalProduct {
  externalId: string;
  title: string;
  description?: string;
  brand?: string | null;
  category?: string | null;
  images: string[];
  attributes: Record<string, string>;
  active: boolean;
  modifiedAt: string;
  skus: CanonicalSku[];
}

export interface CanonicalCustomer {
  name?: string;
  document?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface CanonicalOrderItem {
  externalItemId: string;
  externalVariationId?: string | null;
  skuCode: string | null;
  title: string;
  quantity: number;
  unitPrice: number;
}

export interface CanonicalOrder {
  externalId: string;
  status: CanonicalOrderStatus;
  placedAt: string;
  currency: string;
  itemsTotal: number;
  shippingTotal: number;
  channelFees: number;
  customer: CanonicalCustomer;
  items: CanonicalOrderItem[];
  raw: unknown;
}

/** Evento canônico gerado a partir de um webhook ou notificação. */
export type CanonicalEvent =
  | { kind: "product.changed"; externalId: string }
  | { kind: "product.deleted"; externalId: string }
  | { kind: "order.changed"; externalId: string }
  | { kind: "listing.changed"; externalId: string }
  | { kind: "ignored"; reason: string };

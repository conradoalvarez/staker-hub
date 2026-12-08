import type { CanonicalOrder, CanonicalProduct, CanonicalEvent, CanonicalOrderStatus } from "./canonical.js";

/** Requisição HTTP de webhook já lida pela API, independente do framework. */
export interface RawWebhook {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  body: unknown;
}

export interface ParsedWebhook {
  /** Chave única do evento para deduplicar no banco. */
  dedupKey: string;
  topic: string;
  resource: string;
  event: CanonicalEvent;
}

/** Contrato de um conector de origem (WooCommerce agora; Shopify etc. depois). */
export interface SourceConnector {
  healthCheck(): Promise<void>;
  listProducts(page: number, modifiedAfter?: string): Promise<{ items: CanonicalProduct[]; hasMore: boolean }>;
  getProduct(externalId: string): Promise<CanonicalProduct | null>;
  parseWebhook(req: RawWebhook, secret: string): ParsedWebhook;
  upsertOrder(order: CanonicalOrder, channel: string): Promise<{ externalId: string }>;
  updateOrderStatus(externalId: string, status: CanonicalOrderStatus): Promise<void>;
  setStock(skuExternalId: string, parentExternalId: string | undefined, quantity: number): Promise<void>;
}

/** Contrato de um conector de canal (Mercado Livre agora; Shopee, Amazon, Magalu depois). */
export interface ChannelConnector {
  pushStock(listing: ListingRef, quantity: number): Promise<void>;
  pushPrice(listing: ListingRef, amount: number): Promise<void>;
  fetchOrder(externalId: string): Promise<CanonicalOrder>;
  findListingsBySellerSku(sellerSku: string): Promise<ListingRef[]>;
}

export interface ListingRef {
  listingId: string;
  variationId?: string | null;
}

/** Erro que não adianta repetir (validação, dado faltando): vai para "falha que pede ação". */
export class ActionRequiredError extends Error {
  constructor(message: string, readonly details?: unknown) {
    super(message);
    this.name = "ActionRequiredError";
  }
}

/** Erro temporário (429, 5xx, rede): volta para a fila com backoff. */
export class RetryableError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "RetryableError";
  }
}

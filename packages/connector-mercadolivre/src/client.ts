import {
  raiseForStatus,
  ActionRequiredError,
  type CanonicalOrder,
  type CanonicalOrderStatus,
  type ChannelConnector,
  type ListingRef,
} from "@hub/core";

/** Fornece um access token válido (MlTokenManager.getAccessToken já amarrado à conexão). */
export type TokenProvider = (opts?: { force?: boolean }) => Promise<string>;

interface MlOrder {
  id: number;
  status: string;
  date_created: string;
  currency_id: string;
  total_amount: number;
  buyer: { id: number; nickname?: string; first_name?: string; last_name?: string };
  order_items: {
    item: { id: string; title: string; seller_sku?: string | null; variation_id?: number | null; seller_custom_field?: string | null };
    quantity: number;
    unit_price: number;
    sale_fee?: number;
  }[];
  shipping?: { id?: number };
  tags?: string[];
}

/** Status do pedido no ML -> status canônico. */
export function toCanonicalStatus(o: Pick<MlOrder, "status">): CanonicalOrderStatus {
  switch (o.status) {
    case "paid":
      return "pago";
    case "cancelled":
    case "invalid":
      return "cancelado";
    default:
      return "pendente"; // confirmed, payment_required, payment_in_process, partially_paid
  }
}

export function toCanonicalOrder(o: MlOrder): CanonicalOrder {
  return {
    externalId: String(o.id),
    status: toCanonicalStatus(o),
    placedAt: o.date_created,
    currency: o.currency_id,
    itemsTotal: o.total_amount,
    // Custo do frete vem de /shipments/{id}; fica para a Fase 2 (premissa P6).
    shippingTotal: 0,
    channelFees: o.order_items.reduce((s, i) => s + (i.sale_fee ?? 0) * i.quantity, 0),
    customer: { name: [o.buyer.first_name, o.buyer.last_name].filter(Boolean).join(" ") || o.buyer.nickname },
    items: o.order_items.map((i) => ({
      externalItemId: i.item.id,
      externalVariationId: i.item.variation_id ? String(i.item.variation_id) : null,
      skuCode: i.item.seller_sku || i.item.seller_custom_field || null,
      title: i.item.title,
      quantity: i.quantity,
      unitPrice: i.unit_price,
    })),
    raw: o,
  };
}

export class MercadoLivreConnector implements ChannelConnector {
  constructor(
    private readonly apiBase: string,
    private readonly sellerId: string,
    private readonly token: TokenProvider,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const res = await this.fetchFn(`${this.apiBase.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Token revogado antes da hora (troca de senha, etc.): força uma renovação e tenta uma vez.
    if (res.status === 401 && !retried) {
      await this.token({ force: true });
      return this.request<T>(method, path, body, true);
    }
    await raiseForStatus(res, `Mercado Livre ${method} ${path}`);
    return (await res.json()) as T;
  }

  /**
   * Envia o saldo. Anúncio com variações recebe a quantidade dentro da variação.
   * ATENÇÃO: conferir o modelo User Products / estoque distribuído antes de ir para produção
   * (ver docs/premissas.md, P5).
   */
  async pushStock(listing: ListingRef, quantity: number): Promise<void> {
    const body = listing.variationId
      ? { variations: [{ id: Number(listing.variationId), available_quantity: quantity }] }
      : { available_quantity: quantity };
    await this.request("PUT", `/items/${listing.listingId}`, body);
  }

  async pushPrice(listing: ListingRef, amount: number): Promise<void> {
    const body = listing.variationId
      ? { variations: [{ id: Number(listing.variationId), price: amount }] }
      : { price: amount };
    await this.request("PUT", `/items/${listing.listingId}`, body);
  }

  async fetchOrder(externalId: string): Promise<CanonicalOrder> {
    const o = await this.request<MlOrder>("GET", `/orders/${externalId}`);
    return toCanonicalOrder(o);
  }

  /** Encontra anúncios do vendedor pelo SKU, para vincular anúncios que já existem. */
  async findListingsBySellerSku(sellerSku: string): Promise<ListingRef[]> {
    const qs = new URLSearchParams({ seller_sku: sellerSku });
    const res = await this.request<{ results: string[] }>("GET", `/users/${this.sellerId}/items/search?${qs}`);
    if (res.results.length === 0) return [];
    const items = await this.request<{ code: number; body: { id: string; variations?: { id: number; seller_custom_field?: string; attributes?: { id: string; value_name?: string }[] }[] } }[]>(
      "GET",
      `/items?ids=${res.results.slice(0, 20).join(",")}&attributes=id,variations`,
    );
    const refs: ListingRef[] = [];
    for (const { code, body } of items) {
      if (code !== 200) continue;
      const match = body.variations?.find(
        (v) => v.seller_custom_field === sellerSku || v.attributes?.some((a) => a.id === "SELLER_SKU" && a.value_name === sellerSku),
      );
      refs.push({ listingId: body.id, variationId: match ? String(match.id) : null });
    }
    if (refs.length === 0) throw new ActionRequiredError(`Nenhum anúncio legível para o SKU ${sellerSku}`);
    return refs;
  }
}

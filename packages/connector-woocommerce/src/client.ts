import {
  raiseForStatus,
  ActionRequiredError,
  type CanonicalOrder,
  type CanonicalOrderStatus,
  type CanonicalProduct,
  type RawWebhook,
  type SourceConnector,
} from "@hub/core";
import { toCanonicalProduct, toWooOrderStatus, type WooProduct, type WooVariation } from "./mapping.js";
import { parseWooWebhook } from "./webhook.js";

export interface WooCredentials {
  baseUrl: string; // ex.: https://staker.com.br
  consumerKey: string;
  consumerSecret: string;
}

/** Resolve o código SKU do HUB para os IDs do Woo (produto e variação). */
export type WooSkuResolver = (skuCode: string) => Promise<{ productId: number; variationId?: number } | null>;

type FetchFn = typeof fetch;

export class WooCommerceConnector implements SourceConnector {
  private readonly api: string;
  private readonly auth: string;

  constructor(
    creds: WooCredentials,
    private readonly resolveSku: WooSkuResolver,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    if (!creds.baseUrl.startsWith("https://")) {
      // Basic auth só é seguro sobre HTTPS.
      throw new ActionRequiredError("A URL da loja precisa usar HTTPS");
    }
    this.api = `${creds.baseUrl.replace(/\/$/, "")}/wp-json/wc/v3`;
    this.auth = "Basic " + Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`).toString("base64");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<{ data: T; headers: Headers }> {
    const res = await this.fetchFn(`${this.api}/${path}`, {
      method,
      headers: { Authorization: this.auth, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await raiseForStatus(res, `WooCommerce ${method} ${path}`);
    return { data: (await res.json()) as T, headers: res.headers };
  }

  async healthCheck(): Promise<void> {
    await this.request("GET", "system_status");
  }

  private async variationsOf(productId: number): Promise<WooVariation[]> {
    const all: WooVariation[] = [];
    for (let page = 1; ; page++) {
      const { data, headers } = await this.request<WooVariation[]>(
        "GET",
        `products/${productId}/variations?per_page=100&page=${page}`,
      );
      all.push(...data);
      if (page >= Number(headers.get("x-wp-totalpages") ?? 1)) break;
    }
    return all;
  }

  async listProducts(page: number, modifiedAfter?: string) {
    const qs = new URLSearchParams({ per_page: "50", page: String(page), orderby: "modified", order: "asc" });
    if (modifiedAfter) {
      qs.set("modified_after", modifiedAfter);
      qs.set("dates_are_gmt", "true");
    }
    const { data, headers } = await this.request<WooProduct[]>("GET", `products?${qs}`);
    const items: CanonicalProduct[] = [];
    for (const p of data) {
      items.push(toCanonicalProduct(p, p.type === "variable" ? await this.variationsOf(p.id) : []));
    }
    return { items, hasMore: page < Number(headers.get("x-wp-totalpages") ?? 1) };
  }

  async getProduct(externalId: string): Promise<CanonicalProduct | null> {
    try {
      const { data: p } = await this.request<WooProduct>("GET", `products/${externalId}`);
      return toCanonicalProduct(p, p.type === "variable" ? await this.variationsOf(p.id) : []);
    } catch (e) {
      if (e instanceof ActionRequiredError && (e.details as { status?: number })?.status === 404) return null;
      throw e;
    }
  }

  parseWebhook(req: RawWebhook, secret: string) {
    return parseWooWebhook(req, secret);
  }

  /**
   * Cria (ou encontra) o pedido no Woo. A idempotência fica no HUB (external_ref),
   * mas gravamos o ID do canal em meta_data para conferência manual.
   */
  async upsertOrder(order: CanonicalOrder, channel: string): Promise<{ externalId: string }> {
    const lineItems = [];
    for (const item of order.items) {
      const ids = item.skuCode ? await this.resolveSku(item.skuCode) : null;
      if (!ids) {
        throw new ActionRequiredError(`Item "${item.title}" do pedido ${order.externalId} sem SKU vinculado no Woo`, {
          skuCode: item.skuCode,
        });
      }
      lineItems.push({
        product_id: ids.productId,
        variation_id: ids.variationId,
        quantity: item.quantity,
        // Preço do canal, não o da loja.
        subtotal: (item.unitPrice * item.quantity).toFixed(2),
        total: (item.unitPrice * item.quantity).toFixed(2),
      });
    }
    const [first, ...rest] = (order.customer.name ?? "").split(" ");
    const { data } = await this.request<{ id: number }>("POST", "orders", {
      status: toWooOrderStatus(order.status),
      set_paid: order.status !== "pendente" && order.status !== "cancelado",
      currency: order.currency,
      created_via: `hub-${channel}`,
      customer_note: `Pedido ${channel} ${order.externalId}`,
      billing: { first_name: first ?? "", last_name: rest.join(" "), email: order.customer.email ?? undefined, phone: order.customer.phone ?? undefined },
      line_items: lineItems,
      shipping_lines: order.shippingTotal
        ? [{ method_id: `hub_${channel}`, method_title: `Envio ${channel}`, total: order.shippingTotal.toFixed(2) }]
        : [],
      meta_data: [
        { key: "_hub_channel", value: channel },
        { key: "_hub_channel_order_id", value: order.externalId },
      ],
    });
    return { externalId: String(data.id) };
  }

  async updateOrderStatus(externalId: string, status: CanonicalOrderStatus): Promise<void> {
    await this.request("PUT", `orders/${externalId}`, { status: toWooOrderStatus(status) });
  }

  async setStock(skuExternalId: string, parentExternalId: string | undefined, quantity: number): Promise<void> {
    const path = parentExternalId ? `products/${parentExternalId}/variations/${skuExternalId}` : `products/${skuExternalId}`;
    await this.request("PUT", path, { manage_stock: true, stock_quantity: quantity });
  }
}

/** Tópicos de webhook que o HUB cria na loja. */
export const WOO_WEBHOOK_TOPICS = ["product.created", "product.updated", "product.deleted", "product.restored"] as const;

/** Cria (ou reativa) os webhooks do HUB na loja. Webhooks desativados por falha voltam a "active". */
export async function ensureWooWebhooks(
  creds: WooCredentials,
  deliveryUrl: string,
  secret: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ created: string[]; reactivated: string[] }> {
  const api = `${creds.baseUrl.replace(/\/$/, "")}/wp-json/wc/v3/webhooks`;
  const auth = "Basic " + Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`).toString("base64");
  const headers = { Authorization: auth, "Content-Type": "application/json" };
  const listRes = await fetchFn(`${api}?per_page=100`, { headers });
  await raiseForStatus(listRes, "WooCommerce GET webhooks");
  const existing = (await listRes.json()) as { id: number; topic: string; delivery_url: string; status: string }[];
  const created: string[] = [];
  const reactivated: string[] = [];
  for (const topic of WOO_WEBHOOK_TOPICS) {
    const hook = existing.find((w) => w.topic === topic && w.delivery_url === deliveryUrl);
    if (!hook) {
      const r = await fetchFn(api, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: `HUB ${topic}`, topic, delivery_url: deliveryUrl, secret, status: "active" }),
      });
      await raiseForStatus(r, `WooCommerce POST webhook ${topic}`);
      created.push(topic);
    } else if (hook.status !== "active") {
      const r = await fetchFn(`${api}/${hook.id}`, { method: "PUT", headers, body: JSON.stringify({ status: "active", secret }) });
      await raiseForStatus(r, `WooCommerce PUT webhook ${topic}`);
      reactivated.push(topic);
    }
  }
  return { created, reactivated };
}

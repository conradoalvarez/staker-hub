import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { parseWooWebhook, verifyWooSignature } from "./webhook.js";
import { toCanonicalProduct, type WooProduct, type WooVariation } from "./mapping.js";
import { WooCommerceConnector } from "./client.js";

const secret = "s3cr3t";
const sign = (body: string) => createHmac("sha256", secret).update(body).digest("base64");

describe("webhook do WooCommerce", () => {
  const body = JSON.stringify({ id: 42, date_modified_gmt: "2026-12-08T10:00:00" });

  it("aceita assinatura válida e gera evento de produto", () => {
    const parsed = parseWooWebhook(
      {
        headers: { "x-wc-webhook-topic": "product.updated", "x-wc-webhook-signature": sign(body) },
        rawBody: Buffer.from(body),
        body: JSON.parse(body),
      },
      secret,
    );
    expect(parsed.event).toEqual({ kind: "product.changed", externalId: "42" });
    expect(parsed.dedupKey).toBe("product.updated:42:2026-12-08T10:00:00");
  });

  it("recusa assinatura inválida", () => {
    expect(() =>
      parseWooWebhook(
        { headers: { "x-wc-webhook-topic": "product.updated", "x-wc-webhook-signature": sign("outro") }, rawBody: Buffer.from(body), body: {} },
        secret,
      ),
    ).toThrow(/Assinatura/);
    expect(verifyWooSignature(Buffer.from(body), undefined, secret)).toBe(false);
  });

  it("ignora o ping de criação", () => {
    const parsed = parseWooWebhook({ headers: {}, rawBody: Buffer.from("webhook_id=1"), body: {} }, secret);
    expect(parsed.event.kind).toBe("ignored");
  });
});

const baseProduct: WooProduct = {
  id: 10, name: "Camiseta", type: "variable", status: "publish", sku: "CAM", description: "",
  regular_price: "", sale_price: "", price: "", manage_stock: false, stock_quantity: null, weight: "",
  dimensions: { length: "", width: "", height: "" }, categories: [{ id: 1, name: "Roupas" }],
  images: [{ src: "https://x/1.jpg" }], attributes: [{ name: "Cor", options: ["Azul", "Preta"] }],
  date_modified_gmt: "2026-12-08T10:00:00",
};
const variation = (id: number, sku: string, cor: string, stock: number): WooVariation => ({
  id, status: "publish", sku, regular_price: "79.90", sale_price: "", price: "79.90", manage_stock: true,
  stock_quantity: stock, weight: "0.3", dimensions: { length: "30", width: "20", height: "2" },
  images: [], attributes: [{ name: "Cor", option: cor }], date_modified_gmt: "2026-12-08T10:00:00",
});

describe("mapeamento de produto", () => {
  it("transforma produto variável em SKUs e descarta variação sem SKU", () => {
    const p = toCanonicalProduct(baseProduct, [variation(11, "CAM-AZ", "Azul", 5), variation(12, "", "Preta", 3)]);
    expect(p.skus).toHaveLength(1);
    expect(p.skus[0]).toMatchObject({
      code: "CAM-AZ", externalId: "11", externalParentId: "10", price: 79.9, stock: 5, weightGrams: 300,
      variationAttributes: { Cor: "Azul" }, dimensionsCm: { length: 30, width: 20, height: 2 },
    });
    expect(p.category).toBe("Roupas");
  });
});

describe("cliente WooCommerce", () => {
  it("exige HTTPS", () => {
    expect(() => new WooCommerceConnector({ baseUrl: "http://loja", consumerKey: "k", consumerSecret: "s" }, async () => null)).toThrow();
  });

  it("baixa estoque na variação certa", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const woo = new WooCommerceConnector({ baseUrl: "https://loja.test/", consumerKey: "k", consumerSecret: "s" }, async () => null, fakeFetch);
    await woo.setStock("11", "10", 4);
    expect(calls[0]?.url).toBe("https://loja.test/wp-json/wc/v3/products/10/variations/11");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ manage_stock: true, stock_quantity: 4 });
  });

  it("recusa pedido com item sem SKU vinculado", async () => {
    const woo = new WooCommerceConnector({ baseUrl: "https://loja.test", consumerKey: "k", consumerSecret: "s" }, async () => null, fetch);
    await expect(
      woo.upsertOrder(
        { externalId: "1", status: "pago", placedAt: "", currency: "BRL", itemsTotal: 10, shippingTotal: 0, channelFees: 0, customer: {}, raw: {},
          items: [{ externalItemId: "MLB1", skuCode: "X", title: "Item", quantity: 1, unitPrice: 10 }] },
        "mercadolivre",
      ),
    ).rejects.toThrow(/sem SKU vinculado/);
  });
});

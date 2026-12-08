import { createHmac, timingSafeEqual } from "node:crypto";
import { ActionRequiredError, type ParsedWebhook, type RawWebhook } from "@hub/core";

const header = (req: RawWebhook, name: string): string | undefined => {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

/** O Woo assina o corpo cru com HMAC-SHA256 do segredo do webhook, em base64. */
export function verifyWooSignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Traduz um webhook do Woo em evento canônico.
 * O Woo não deduplica nem garante ordem, então a chave inclui date_modified_gmt:
 * o mesmo estado recebido duas vezes é descartado; um estado novo passa.
 */
export function parseWooWebhook(req: RawWebhook, secret: string): ParsedWebhook {
  const topic = header(req, "x-wc-webhook-topic") ?? "";
  // O Woo manda um ping "webhook_id=N" sem assinatura ao criar o webhook.
  if (!topic) {
    return { dedupKey: `ping:${Date.now()}`, topic: "ping", resource: "", event: { kind: "ignored", reason: "ping" } };
  }
  if (!verifyWooSignature(req.rawBody, header(req, "x-wc-webhook-signature"), secret)) {
    throw new ActionRequiredError("Assinatura do webhook do WooCommerce inválida");
  }
  const body = (req.body ?? {}) as { id?: number; date_modified_gmt?: string; parent_id?: number };
  const id = String(body.id ?? "");
  const version = body.date_modified_gmt ?? header(req, "x-wc-webhook-delivery-id") ?? "";
  const dedupKey = `${topic}:${id}:${version}`;

  switch (topic) {
    case "product.created":
    case "product.updated":
    case "product.restored":
      return { dedupKey, topic, resource: `products/${id}`, event: { kind: "product.changed", externalId: id } };
    case "product.deleted":
      return { dedupKey, topic, resource: `products/${id}`, event: { kind: "product.deleted", externalId: id } };
    case "order.created":
    case "order.updated":
      return { dedupKey, topic, resource: `orders/${id}`, event: { kind: "order.changed", externalId: id } };
    default:
      return { dedupKey, topic, resource: id, event: { kind: "ignored", reason: `tópico ${topic}` } };
  }
}

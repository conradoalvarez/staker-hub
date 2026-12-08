import { ActionRequiredError, type ParsedWebhook } from "@hub/core";

/** Formato da notificação do ML (conferido na documentação em 08/12/2026). */
export interface MlNotification {
  _id?: string;
  resource: string;
  user_id: number | string;
  topic: string;
  application_id: number | string;
  attempts?: number;
  sent?: string;
  received?: string;
}

/** IPs de origem publicados pelo ML. Uso opcional, como filtro extra no Cloudflare. */
export const ML_NOTIFICATION_IPS = ["54.88.218.97", "18.215.140.160", "18.213.114.129", "18.206.34.84"];

/** Tópicos que o MVP assina no app do ML. */
export const MVP_TOPICS = ["orders_v2", "items", "shipments", "items_prices"] as const;

const lastSegment = (resource: string) => resource.split("?")[0]!.split("/").filter(Boolean).pop() ?? "";

/**
 * Traduz a notificação. O aviso não traz o dado: só o caminho do recurso,
 * que o worker busca depois. A validação é conferir application_id e user_id
 * contra conexões conhecidas (feita por quem chama, via isKnownUser).
 */
export function parseMlNotification(
  body: unknown,
  appId: string,
  isKnownUser: (userId: string) => boolean,
): ParsedWebhook & { userId: string } {
  const n = body as Partial<MlNotification>;
  if (!n || typeof n.resource !== "string" || typeof n.topic !== "string" || n.user_id == null) {
    throw new ActionRequiredError("Notificação do Mercado Livre em formato inesperado", body);
  }
  if (String(n.application_id) !== appId) {
    throw new ActionRequiredError(`Notificação de outro app (${n.application_id})`);
  }
  const userId = String(n.user_id);
  if (!isKnownUser(userId)) {
    throw new ActionRequiredError(`Notificação de vendedor não conectado (${userId})`);
  }
  // O ML reenvia a mesma notificação por até 1 hora; _id é estável entre tentativas.
  const dedupKey = n._id ? `ml:${n._id}` : `ml:${n.topic}:${n.resource}:${n.sent ?? ""}`;
  const id = lastSegment(n.resource);
  const base = { dedupKey, topic: n.topic, resource: n.resource, userId };

  switch (n.topic) {
    case "orders_v2":
      return { ...base, event: { kind: "order.changed", externalId: id } };
    case "items":
    case "items_prices":
      return { ...base, event: { kind: "listing.changed", externalId: n.resource.match(/MLB\d+/)?.[0] ?? id } };
    default:
      return { ...base, event: { kind: "ignored", reason: `tópico ${n.topic} fora do MVP` } };
  }
}

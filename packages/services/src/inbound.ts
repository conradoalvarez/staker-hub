import type { Db } from "@hub/core/db";
import { schema } from "@hub/core/db";
import type { ParsedWebhook } from "@hub/core";
import type { JobBus } from "@hub/jobs";

/**
 * Grava o evento bruto e enfileira. Retorna false quando é duplicado
 * (índice único em source + dedup_key), e nesse caso não enfileira nada.
 */
export async function recordInbound(
  db: Db,
  bus: JobBus,
  source: "woocommerce" | "mercadolivre",
  connectionId: string | null,
  parsed: ParsedWebhook,
  payload: unknown,
): Promise<boolean> {
  if (parsed.event.kind === "ignored") return false;
  const rows = await db
    .insert(schema.inboundEvent)
    .values({ source, connectionId, topic: parsed.topic, resource: parsed.resource, dedupKey: parsed.dedupKey, payload: payload as object })
    .onConflictDoNothing()
    .returning({ id: schema.inboundEvent.id });
  const row = rows[0];
  if (!row) return false;
  await bus.enqueue("inbound", { inboundEventId: row.id });
  return true;
}

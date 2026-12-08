import { Worker, UnrecoverableError, type Job } from "bullmq";
import { ActionRequiredError } from "@hub/core";
import { createDb, schema, type Db } from "@hub/core/db";
import { createRedis, JobBus, QUEUES, type QueueName } from "@hub/jobs";
import { Connections, loadConfig } from "@hub/services";
import { createHandlers, type Handlers } from "./handlers.js";

/**
 * Limite de envio ao ML por fila. O ML não publica números (limite por app e por endpoint),
 * então começamos conservadores e ajustamos pelos 429 medidos (premissa P8).
 */
const LIMITS: Partial<Record<QueueName, { max: number; duration: number }>> = {
  stock: { max: 5, duration: 1000 },
  price: { max: 3, duration: 1000 },
  catalog: { max: 2, duration: 1000 },
  orders: { max: 5, duration: 1000 },
};

const CONCURRENCY: Record<QueueName, number> = { inbound: 5, orders: 2, stock: 3, price: 2, catalog: 1, maintenance: 1 };

async function log(db: Db, job: Job, status: (typeof schema.jobStatus.enumValues)[number], output?: unknown, error?: string) {
  const data = job.data as { connectionId?: string; skuId?: string; orderId?: string; inboundEventId?: string };
  await db
    .insert(schema.syncLog)
    .values({
      connectionId: data.connectionId ?? null,
      queue: job.queueName,
      jobName: job.name,
      jobId: job.id ?? "",
      entity: data.skuId ? "sku" : data.orderId ? "order" : data.inboundEventId ? "inbound_event" : null,
      entityId: data.skuId ?? data.orderId ?? data.inboundEventId ?? null,
      attempt: job.attemptsMade + 1,
      status,
      error: error ?? null,
      input: job.data,
      output: (output ?? null) as object,
    })
    .catch(() => undefined); // log nunca derruba o job
}

export function startWorkers(handlers: Handlers, db: Db, redisUrl: string) {
  return (Object.values(QUEUES) as QueueName[]).map((name) => {
    const worker = new Worker(
      name,
      async (job) => {
        try {
          const out = await (handlers[name] as (d: unknown) => Promise<unknown>)(job.data);
          await log(db, job, "sucesso", out);
          return out;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (e instanceof ActionRequiredError) {
            // Não adianta repetir: vai para o painel como "falha que pede ação".
            await log(db, job, "falha_acao", (e as ActionRequiredError).details, msg);
            throw new UnrecoverableError(msg);
          }
          const last = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
          await log(db, job, last ? "morto" : "falha_retry", undefined, msg);
          throw e;
        }
      },
      { connection: createRedis(redisUrl), concurrency: CONCURRENCY[name], limiter: LIMITS[name] },
    );
    worker.on("error", (err) => console.error(`[${name}]`, err));
    return worker;
  });
}

/** Tarefas agendadas: renovar tokens, reconciliar a loja e buscar avisos perdidos do ML. */
export async function scheduleMaintenance(bus: JobBus) {
  const q = bus.queue("maintenance");
  await q.upsertJobScheduler("refresh-tokens", { every: 15 * 60 * 1000 }, { name: "maintenance", data: { task: "refresh-tokens" } });
  await q.upsertJobScheduler("reconcile-woo", { every: 10 * 60 * 1000 }, { name: "maintenance", data: { task: "reconcile-woo" } });
  await q.upsertJobScheduler("ml-missed-feeds", { every: 60 * 60 * 1000 }, { name: "maintenance", data: { task: "ml-missed-feeds" } });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const redis = createRedis(cfg.REDIS_URL);
  const db = createDb(cfg.DATABASE_URL);
  const bus = new JobBus(redis);
  const handlers = createHandlers({ cfg, db, bus, connections: new Connections(db, cfg, redis) });
  const workers = startWorkers(handlers, db, cfg.REDIS_URL);
  await scheduleMaintenance(bus);
  console.log(`worker no ar: ${workers.length} filas`);
  const stop = async () => {
    await Promise.all(workers.map((w) => w.close()));
    await bus.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

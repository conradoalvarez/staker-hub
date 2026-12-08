import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";

/**
 * Filas separadas por tipo e prioridade (ver documento de arquitetura).
 * Os jobs carregam só IDs: o worker lê o estado atual no banco na hora de processar,
 * então várias mudanças do mesmo SKU na fila resultam num único envio com o valor mais novo.
 */
export const QUEUES = {
  inbound: "inbound", // eventos recebidos por webhook
  orders: "orders",
  stock: "stock",
  price: "price",
  catalog: "catalog",
  maintenance: "maintenance",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface JobPayloads {
  inbound: { inboundEventId: string };
  orders: { orderId: string; action: "push-to-source" | "update-source-status" };
  stock: { connectionId: string; skuId: string };
  price: { connectionId: string; skuId: string };
  catalog: { connectionId: string; skuId: string; action: "link-by-sku" };
  maintenance: { task: "refresh-tokens" | "reconcile-woo" | "ml-missed-feeds"; connectionId?: string };
}

/** Retry com backoff exponencial: 8 tentativas, de 30 s até perto de 1 h. */
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 8,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 10_000 },
  removeOnFail: false, // fica visível como "morto" até alguém reprocessar
};

export const PRIORITY: Record<QueueName, number> = {
  inbound: 1,
  orders: 1,
  stock: 1,
  price: 5,
  catalog: 10,
  maintenance: 10,
};

/** jobId determinístico: impede dois jobs iguais esperando ao mesmo tempo. (BullMQ não aceita ":" em IDs.) */
export function jobIdFor<Q extends QueueName>(queue: Q, data: JobPayloads[Q]): string {
  switch (queue) {
    case "inbound":
      return `inbound_${(data as JobPayloads["inbound"]).inboundEventId}`;
    case "orders": {
      const d = data as JobPayloads["orders"];
      return `orders_${d.action}_${d.orderId}`;
    }
    case "stock":
    case "price":
    case "catalog": {
      const d = data as JobPayloads["stock"];
      return `${queue}_${d.connectionId}_${d.skuId}`;
    }
    default: {
      const d = data as JobPayloads["maintenance"];
      return `maintenance_${d.task}_${d.connectionId ?? "all"}`;
    }
  }
}

export function createRedis(url: string) {
  // BullMQ exige maxRetriesPerRequest = null nas conexões dos workers.
  return new Redis(url, { maxRetriesPerRequest: null });
}

export class JobBus {
  private readonly queues = new Map<QueueName, Queue>();
  constructor(private readonly connection: Redis) {}

  queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection, defaultJobOptions: DEFAULT_JOB_OPTIONS });
      this.queues.set(name, q);
    }
    return q;
  }

  async enqueue<Q extends QueueName>(name: Q, data: JobPayloads[Q], opts: JobsOptions = {}) {
    return this.queue(name).add(name, data, { jobId: jobIdFor(name, data), priority: PRIORITY[name], ...opts });
  }

  async close() {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

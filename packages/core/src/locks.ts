import { randomUUID } from "node:crypto";

/** Subconjunto do cliente Redis (ioredis) usado pela trava. Facilita testar sem Redis. */
export interface LockRedis {
  set(key: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<"OK" | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/**
 * Executa fn com uma trava distribuída. Usada na renovação do token do ML:
 * o refresh token é de uso único, então duas renovações simultâneas derrubam a conexão.
 * Se a trava estiver ocupada, espera e tenta de novo até waitMs.
 */
export async function withLock<T>(
  redis: LockRedis,
  key: string,
  fn: () => Promise<T>,
  opts: { ttlMs?: number; waitMs?: number; pollMs?: number } = {},
): Promise<T> {
  const ttl = opts.ttlMs ?? 30_000;
  const deadline = Date.now() + (opts.waitMs ?? 35_000);
  const poll = opts.pollMs ?? 250;
  const token = randomUUID();
  const lockKey = `lock:${key}`;

  while ((await redis.set(lockKey, token, "PX", ttl, "NX")) !== "OK") {
    if (Date.now() > deadline) throw new Error(`Trava ocupada: ${key}`);
    await new Promise((r) => setTimeout(r, poll));
  }
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE, 1, lockKey, token);
  }
}

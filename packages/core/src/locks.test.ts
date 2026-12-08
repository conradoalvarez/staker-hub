import { describe, it, expect } from "vitest";
import { withLock, type LockRedis } from "./locks.js";

function fakeRedis(): LockRedis {
  const store = new Map<string, string>();
  return {
    async set(key, value) {
      if (store.has(key)) return null;
      store.set(key, value);
      return "OK";
    },
    async eval(_s, _n, key, token) {
      if (key && store.get(key) === token) store.delete(key);
      return 1;
    },
  };
}

describe("withLock", () => {
  it("serializa execuções concorrentes na mesma chave", async () => {
    const redis = fakeRedis();
    const order: string[] = [];
    const task = (name: string) =>
      withLock(redis, "ml:refresh:1", async () => {
        order.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 20));
        order.push(`${name}:end`);
      }, { pollMs: 5 });
    await Promise.all([task("a"), task("b")]);
    expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });
  it("desiste depois do tempo de espera", async () => {
    const redis = fakeRedis();
    await redis.set("lock:k", "outro", "PX", 1000, "NX");
    await expect(withLock(redis, "k", async () => 1, { waitMs: 30, pollMs: 5 })).rejects.toThrow("Trava ocupada");
  });
});

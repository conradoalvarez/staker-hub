import { describe, it, expect } from "vitest";
import { applyPriceRule, pickRule } from "./pricing.js";
import { channelStock } from "./stock.js";
import { encrypt, decrypt, encryptJson, decryptJson } from "./crypto.js";
import { randomBytes } from "node:crypto";

describe("applyPriceRule", () => {
  it("sem regra devolve o preço base", () => {
    expect(applyPriceRule(99.9)).toBe(99.9);
  });
  it("aplica markup e valor fixo", () => {
    expect(applyPriceRule(100, { markupPercent: 15, fixedAmount: 5 })).toBe(120);
  });
  it("arredonda para cima até o final ,90", () => {
    expect(applyPriceRule(123.41, { roundingEnding: 0.9 })).toBe(123.9);
    expect(applyPriceRule(123.95, { roundingEnding: 0.9 })).toBe(124.9);
    expect(applyPriceRule(123.9, { roundingEnding: 0.9 })).toBe(123.9);
  });
  it("respeita o preço mínimo", () => {
    expect(applyPriceRule(10, { markupPercent: 10, minAmount: 19.9 })).toBe(19.9);
  });
  it("recusa preço base inválido", () => {
    expect(() => applyPriceRule(-1)).toThrow();
  });
  it("regra do SKU vence a global", () => {
    const rules = [{ skuId: null, n: 1 }, { skuId: "a", n: 2 }];
    expect(pickRule(rules, "a")?.n).toBe(2);
    expect(pickRule(rules, "b")?.n).toBe(1);
  });
});

describe("channelStock", () => {
  it("desconta reservado e segurança, sem negativo", () => {
    expect(channelStock(10, 2, { safetyStock: 3 })).toBe(5);
    expect(channelStock(2, 1, { safetyStock: 5 })).toBe(0);
  });
  it("limita ao máximo exibido", () => {
    expect(channelStock(500, 0, { maxDisplayed: 50 })).toBe(50);
  });
});

describe("crypto", () => {
  const key = randomBytes(32).toString("base64");
  it("cifra e decifra", () => {
    const enc = encrypt("segredo", key);
    expect(enc).not.toContain("segredo");
    expect(decrypt(enc, key)).toBe("segredo");
    expect(decryptJson<{ a: number }>(encryptJson({ a: 1 }, key), key)).toEqual({ a: 1 });
  });
  it("falha com chave errada", () => {
    const enc = encrypt("x", key);
    expect(() => decrypt(enc, randomBytes(32).toString("base64"))).toThrow();
  });
});

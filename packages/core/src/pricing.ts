/**
 * Regra de preço por canal aplicada sobre o preço base da origem.
 * Ordem: markup % -> valor fixo -> arredondamento para o final escolhido -> preço mínimo.
 * Trabalha em centavos inteiros para não acumular erro de ponto flutuante.
 */
export interface PriceRuleInput {
  markupPercent?: number;
  fixedAmount?: number;
  /** Ex.: 0.9 faz 123,41 virar 123,90; 0.99 vira 123,99. */
  roundingEnding?: number | null;
  minAmount?: number | null;
}

const toCents = (v: number) => Math.round(v * 100);

export function applyPriceRule(basePrice: number, rule: PriceRuleInput = {}): number {
  if (!Number.isFinite(basePrice) || basePrice < 0) {
    throw new Error(`Preço base inválido: ${basePrice}`);
  }
  let cents = toCents(basePrice);
  cents = Math.round(cents * (1 + (rule.markupPercent ?? 0) / 100));
  cents += toCents(rule.fixedAmount ?? 0);

  if (rule.roundingEnding != null) {
    const ending = toCents(rule.roundingEnding);
    if (ending < 0 || ending > 99) throw new Error("roundingEnding deve estar entre 0 e 0,99");
    const reais = Math.floor(cents / 100);
    let rounded = reais * 100 + ending;
    // Sempre arredonda para cima, para nunca vender abaixo da regra.
    if (rounded < cents) rounded += 100;
    cents = rounded;
  }

  if (rule.minAmount != null) cents = Math.max(cents, toCents(rule.minAmount));
  return cents / 100;
}

/** Escolhe a regra mais específica: a do SKU vence a global. */
export function pickRule<T extends { skuId: string | null }>(rules: T[], skuId: string): T | undefined {
  return rules.find((r) => r.skuId === skuId) ?? rules.find((r) => r.skuId === null);
}

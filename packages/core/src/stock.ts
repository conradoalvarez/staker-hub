/**
 * Saldo que um canal deve exibir.
 * disponível - reservado - estoque de segurança do canal, nunca negativo,
 * e limitado ao máximo exibido quando configurado.
 */
export interface ChannelStockSettings {
  safetyStock?: number;
  maxDisplayed?: number | null;
}

export function channelStock(available: number, reserved: number, settings: ChannelStockSettings = {}): number {
  const free = available - reserved - (settings.safetyStock ?? 0);
  let qty = Math.max(0, Math.floor(free));
  if (settings.maxDisplayed != null) qty = Math.min(qty, settings.maxDisplayed);
  return qty;
}

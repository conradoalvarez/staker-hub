import { ActionRequiredError, RetryableError } from "./contracts.js";

/** Converte a resposta HTTP de uma API externa no tipo de erro certo para a fila. */
export async function raiseForStatus(res: Response, context: string): Promise<void> {
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  const msg = `${context}: HTTP ${res.status} ${body.slice(0, 500)}`;
  if (res.status === 429 || res.status >= 500) {
    const ra = Number(res.headers.get("retry-after"));
    throw new RetryableError(msg, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
  }
  throw new ActionRequiredError(msg, { status: res.status, body });
}

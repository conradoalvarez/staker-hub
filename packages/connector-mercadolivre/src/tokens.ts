import { withLock, type LockRedis } from "@hub/core";
import { InvalidGrantError, needsRefresh, refreshTokens, type MlAppConfig, type MlTokenSet } from "./oauth.js";

/** Onde os tokens de cada conexão ficam guardados (no app: tabela connection, cifrado). */
export interface MlTokenStore {
  load(connectionId: string): Promise<MlTokenSet | null>;
  save(connectionId: string, tokens: MlTokenSet): Promise<void>;
  markReauthorize(connectionId: string, reason: string): Promise<void>;
}

/**
 * Entrega um access token válido. A renovação roda sob trava distribuída por conexão
 * e relê o token depois de pegar a trava: se outro worker já renovou, usa o novo
 * em vez de gastar (e invalidar) o refresh token.
 */
export class MlTokenManager {
  constructor(
    private readonly cfg: MlAppConfig,
    private readonly store: MlTokenStore,
    private readonly redis: LockRedis,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async getAccessToken(connectionId: string, opts: { force?: boolean } = {}): Promise<string> {
    const current = await this.store.load(connectionId);
    if (!current) throw new InvalidGrantError(`Conexão ${connectionId} sem tokens do Mercado Livre`);
    if (!opts.force && !needsRefresh(current)) return current.accessToken;

    return withLock(this.redis, `ml:refresh:${connectionId}`, async () => {
      const fresh = await this.store.load(connectionId);
      if (!fresh) throw new InvalidGrantError(`Conexão ${connectionId} sem tokens do Mercado Livre`);
      if (fresh.refreshToken !== current.refreshToken || (!opts.force && !needsRefresh(fresh))) {
        return fresh.accessToken; // outro worker renovou enquanto esperávamos
      }
      try {
        const next = await refreshTokens(this.cfg, fresh.refreshToken, this.fetchFn);
        await this.store.save(connectionId, next);
        return next.accessToken;
      } catch (e) {
        if (e instanceof InvalidGrantError) await this.store.markReauthorize(connectionId, e.message);
        throw e;
      }
    });
  }
}

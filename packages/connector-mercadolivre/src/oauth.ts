import { createHash, randomBytes } from "node:crypto";
import { raiseForStatus, ActionRequiredError } from "@hub/core";

/**
 * OAuth 2.0 do Mercado Livre (conferido na documentação em 08/12/2026):
 * - autorização em {authBase}/authorization, troca em {apiBase}/oauth/token
 * - PKCE opcional por app; usamos S256
 * - o ML não valida o state: o HUB gera, guarda e confere
 * - refresh token vale 6 meses e é de USO ÚNICO; só o último emitido vale
 * - usamos sempre o expires_in da resposta (a doc cita 6 h, o exemplo mostra 3 h)
 */
export interface MlAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authBase: string; // https://auth.mercadolivre.com.br
  apiBase: string; // https://api.mercadolibre.com
}

export interface MlTokenSet {
  accessToken: string;
  refreshToken: string;
  userId: string;
  scope: string;
  /** Epoch em ms. */
  expiresAt: number;
}

export class InvalidGrantError extends ActionRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidGrantError";
  }
}

const b64url = (buf: Buffer) => buf.toString("base64url");

export function createPkcePair() {
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function createState() {
  return b64url(randomBytes(24));
}

export function buildAuthorizationUrl(cfg: MlAppConfig, state: string, codeChallenge: string): string {
  const qs = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${cfg.authBase.replace(/\/$/, "")}/authorization?${qs}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  user_id: number;
  scope: string;
  expires_in: number;
}

async function tokenRequest(cfg: MlAppConfig, params: Record<string, string>, fetchFn: typeof fetch, now: number): Promise<MlTokenSet> {
  const res = await fetchFn(`${cfg.apiBase.replace(/\/$/, "")}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...params }),
  });
  if (res.status === 400) {
    const body = (await res.clone().json().catch(() => ({}))) as { error?: string; message?: string };
    if (body.error === "invalid_grant") {
      throw new InvalidGrantError(`Mercado Livre recusou o token (invalid_grant): ${body.message ?? ""}`.trim());
    }
  }
  await raiseForStatus(res, "Mercado Livre oauth/token");
  const data = (await res.json()) as TokenResponse;
  if (!data.refresh_token) {
    throw new ActionRequiredError("O app do Mercado Livre precisa do escopo offline_access para receber refresh token");
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    userId: String(data.user_id),
    scope: data.scope,
    expiresAt: now + data.expires_in * 1000,
  };
}

export function exchangeCode(cfg: MlAppConfig, code: string, codeVerifier: string, fetchFn: typeof fetch = fetch, now = Date.now()) {
  return tokenRequest(cfg, { grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, code_verifier: codeVerifier }, fetchFn, now);
}

export function refreshTokens(cfg: MlAppConfig, refreshToken: string, fetchFn: typeof fetch = fetch, now = Date.now()) {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchFn, now);
}

/** Renova com 30 minutos de folga. */
export const REFRESH_MARGIN_MS = 30 * 60 * 1000;
export const needsRefresh = (t: Pick<MlTokenSet, "expiresAt">, now = Date.now()) => t.expiresAt - now <= REFRESH_MARGIN_MS;

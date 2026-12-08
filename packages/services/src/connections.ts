import { and, eq, sql } from "drizzle-orm";
import { decryptJson, encryptJson } from "@hub/core";
import type { Db } from "@hub/core/db";
import { schema } from "@hub/core/db";
import { WooCommerceConnector, type WooCredentials } from "@hub/connector-woocommerce";
import { MercadoLivreConnector, MlTokenManager, type MlTokenSet, type MlTokenStore } from "@hub/connector-mercadolivre";
import type { LockRedis } from "@hub/core";
import { mlAppConfig, type Config } from "./config.js";

const { connection, externalRef, sku } = schema;
export type ConnectionRow = typeof connection.$inferSelect;

export interface WooStoredCredentials extends WooCredentials {
  webhookSecret: string;
}

export class Connections {
  constructor(private readonly db: Db, private readonly cfg: Config, private readonly redis: LockRedis) {}

  async get(id: string): Promise<ConnectionRow> {
    const row = await this.db.query.connection.findFirst({ where: eq(connection.id, id) });
    if (!row) throw new Error(`Conexão ${id} não existe`);
    return row;
  }

  async byTenant(tenantId: string, type: ConnectionRow["type"]) {
    return this.db.query.connection.findMany({
      where: and(eq(connection.tenantId, tenantId), eq(connection.type, type), eq(connection.status, "ativa")),
    });
  }

  async mlByUserId(userId: string) {
    return this.db.query.connection.findFirst({
      where: and(eq(connection.type, "mercadolivre"), eq(connection.externalAccountId, userId)),
    });
  }

  credentials<T>(row: ConnectionRow): T {
    if (!row.credentialsEnc) throw new Error(`Conexão ${row.id} sem credenciais`);
    return decryptJson<T>(row.credentialsEnc, this.cfg.HUB_MASTER_KEY);
  }

  async createWoo(tenantId: string, name: string, creds: WooStoredCredentials) {
    const [row] = await this.db
      .insert(connection)
      .values({
        tenantId,
        type: "woocommerce",
        role: "origem",
        name,
        externalAccountId: creds.baseUrl,
        credentialsEnc: encryptJson(creds, this.cfg.HUB_MASTER_KEY),
      })
      .returning();
    return row!;
  }

  /** Cria ou atualiza a conexão do ML depois do OAuth (reautorizar reaproveita a mesma linha). */
  async upsertMl(tenantId: string, tokens: MlTokenSet, name: string) {
    const values = {
      tenantId,
      type: "mercadolivre" as const,
      role: "canal" as const,
      name,
      status: "ativa" as const,
      externalAccountId: tokens.userId,
      credentialsEnc: encryptJson(tokens, this.cfg.HUB_MASTER_KEY),
      accessTokenExpiresAt: new Date(tokens.expiresAt),
      lastError: null,
    };
    const [row] = await this.db
      .insert(connection)
      .values(values)
      .onConflictDoUpdate({
        target: [connection.type, connection.externalAccountId],
        set: { ...values, updatedAt: sql`now()` },
      })
      .returning();
    return row!;
  }

  tokenStore(): MlTokenStore {
    return {
      load: async (id) => {
        const row = await this.get(id);
        return row.credentialsEnc ? decryptJson<MlTokenSet>(row.credentialsEnc, this.cfg.HUB_MASTER_KEY) : null;
      },
      save: async (id, tokens) => {
        await this.db
          .update(connection)
          .set({
            credentialsEnc: encryptJson(tokens, this.cfg.HUB_MASTER_KEY),
            accessTokenExpiresAt: new Date(tokens.expiresAt),
            status: "ativa",
            lastError: null,
            updatedAt: sql`now()`,
          })
          .where(eq(connection.id, id));
      },
      markReauthorize: async (id, reason) => {
        await this.db
          .update(connection)
          .set({ status: "reautorizar", lastError: reason, updatedAt: sql`now()` })
          .where(eq(connection.id, id));
      },
    };
  }

  mlTokenManager() {
    return new MlTokenManager(mlAppConfig(this.cfg), this.tokenStore(), this.redis);
  }

  async mercadoLivre(row: ConnectionRow) {
    const mgr = this.mlTokenManager();
    return new MercadoLivreConnector(this.cfg.ML_API_BASE, row.externalAccountId!, (o) => mgr.getAccessToken(row.id, o));
  }

  async woo(row: ConnectionRow) {
    const creds = this.credentials<WooStoredCredentials>(row);
    return new WooCommerceConnector(creds, async (code) => {
      // SKU do HUB -> IDs do Woo, a partir dos vínculos gravados na importação.
      const found = await this.db
        .select({ externalId: externalRef.externalId, parent: externalRef.externalSubId })
        .from(externalRef)
        .innerJoin(sku, eq(sku.id, externalRef.internalId))
        .where(and(eq(externalRef.connectionId, row.id), eq(externalRef.entity, "sku"), eq(sku.code, code)))
        .limit(1);
      const ref = found[0];
      if (!ref) return null;
      return ref.parent
        ? { productId: Number(ref.parent), variationId: Number(ref.externalId) }
        : { productId: Number(ref.externalId) };
    });
  }
}

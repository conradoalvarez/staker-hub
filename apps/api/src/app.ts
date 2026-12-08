import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Redis } from "ioredis";
import { desc, eq, and } from "drizzle-orm";
import { ActionRequiredError } from "@hub/core";
import { schema, type Db } from "@hub/core/db";
import type { JobBus, QueueName } from "@hub/jobs";
import { QUEUES } from "@hub/jobs";
import { Connections, recordInbound, mlAppConfig, type Config, type WooStoredCredentials } from "@hub/services";
import { parseWooWebhook, ensureWooWebhooks } from "@hub/connector-woocommerce";
import {
  parseMlNotification,
  buildAuthorizationUrl,
  createPkcePair,
  createState,
  exchangeCode,
} from "@hub/connector-mercadolivre";

export type ApiRedis = Redis;

export interface AppDeps {
  cfg: Config;
  db: Db;
  bus: JobBus;
  redis: ApiRedis;
  fetchFn?: typeof fetch;
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const { cfg, db, bus, redis } = deps;
  const fetchFn = deps.fetchFn ?? fetch;
  const connections = new Connections(db, cfg, redis);
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: 2 * 1024 * 1024 });

  // Guarda o corpo cru: a assinatura do Woo é calculada sobre os bytes exatos.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, {});
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch (e) {
      done(e as Error, undefined);
    }
  });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "buffer" }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    done(null, Object.fromEntries(new URLSearchParams((body as Buffer).toString("utf8"))));
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ActionRequiredError || err instanceof z.ZodError) {
      return reply.status(400).send({ error: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: "erro interno" });
  });

  app.get("/health", async () => {
    await redis.ping();
    await db.execute("select 1");
    return { ok: true };
  });

  // ---------- Webhooks ----------

  /** Woo: valida assinatura, grava, responde 200. Nada pesado aqui dentro. */
  app.post<{ Params: { connectionId: string } }>("/webhooks/woocommerce/:connectionId", async (req, reply) => {
    const conn = await connections.get(req.params.connectionId).catch(() => null);
    if (!conn || conn.type !== "woocommerce") return reply.status(404).send();
    const { webhookSecret } = connections.credentials<WooStoredCredentials>(conn);
    const parsed = parseWooWebhook(
      { headers: req.headers, rawBody: req.rawBody ?? Buffer.alloc(0), body: req.body },
      webhookSecret,
    );
    await recordInbound(db, bus, "woocommerce", conn.id, parsed, req.body);
    return reply.status(200).send({ ok: true });
  });

  /**
   * ML: responde 200 imediatamente (o ML reenvia por 1 h sem 200).
   * Notificação inválida também recebe 200 para não gerar reenvio inútil; fica só no log.
   */
  app.post("/webhooks/mercadolivre", async (req, reply) => {
    try {
      const body = req.body as { user_id?: unknown };
      const conn = body?.user_id != null ? await connections.mlByUserId(String(body.user_id)) : undefined;
      const parsed = parseMlNotification(req.body, cfg.ML_CLIENT_ID, () => Boolean(conn));
      await recordInbound(db, bus, "mercadolivre", conn!.id, parsed, req.body);
    } catch (e) {
      if (e instanceof ActionRequiredError) req.log.warn({ err: e.message }, "notificação do ML descartada");
      else throw e;
    }
    return reply.status(200).send({ ok: true });
  });

  // ---------- OAuth do Mercado Livre ----------

  const requireAdmin = async (req: FastifyRequest) => {
    const header = req.headers.authorization?.replace(/^Bearer /, "");
    const query = (req.query as { key?: string })?.key;
    const given = header ?? query ?? "";
    if (!safeEqual(given, cfg.ADMIN_TOKEN)) {
      const err = new Error("não autorizado") as Error & { statusCode: number };
      err.statusCode = 401;
      throw err;
    }
  };

  app.get("/oauth/mercadolivre/start", { preHandler: requireAdmin }, async (req, reply) => {
    const q = z.object({ tenantId: z.string().uuid(), name: z.string().default("Mercado Livre") }).parse(req.query);
    const state = createState();
    const pkce = createPkcePair();
    await redis.set(`oauth:ml:${state}`, JSON.stringify({ ...q, verifier: pkce.verifier }), "EX", 600);
    return reply.redirect(buildAuthorizationUrl(mlAppConfig(cfg), state, pkce.challenge));
  });

  app.get("/oauth/mercadolivre/callback", async (req, reply) => {
    const q = z.object({ code: z.string(), state: z.string() }).parse(req.query);
    const saved = await redis.getdel(`oauth:ml:${q.state}`);
    if (!saved) return reply.status(400).send({ error: "state inválido ou expirado; comece a conexão de novo" });
    const { tenantId, name, verifier } = JSON.parse(saved) as { tenantId: string; name: string; verifier: string };
    const tokens = await exchangeCode(mlAppConfig(cfg), q.code, verifier, fetchFn);
    const conn = await connections.upsertMl(tenantId, tokens, name);
    return reply.type("text/html").send(
      `<p>Conta do Mercado Livre conectada (vendedor ${tokens.userId}). Conexão ${conn.id}. Pode fechar esta janela.</p>`,
    );
  });

  // ---------- Admin (até o painel existir) ----------

  app.register(async (admin) => {
    admin.addHook("preHandler", requireAdmin);

    admin.post("/admin/tenants", async (req) => {
      const body = z.object({ name: z.string().min(1) }).parse(req.body);
      const [row] = await db.insert(schema.tenant).values(body).returning();
      return row;
    });

    /** Conecta a loja Woo: guarda as chaves cifradas, cria os webhooks e agenda a importação. */
    admin.post("/admin/connections/woocommerce", async (req) => {
      const body = z
        .object({
          tenantId: z.string().uuid(),
          name: z.string().default("Loja WooCommerce"),
          baseUrl: z.string().url().startsWith("https://"),
          consumerKey: z.string().startsWith("ck_"),
          consumerSecret: z.string().startsWith("cs_"),
        })
        .parse(req.body);
      const creds: WooStoredCredentials = { ...body, webhookSecret: randomBytes(32).toString("hex") };
      const conn = await connections.createWoo(body.tenantId, body.name, creds);
      const deliveryUrl = `${cfg.PUBLIC_API_URL.replace(/\/$/, "")}/webhooks/woocommerce/${conn.id}`;
      const hooks = await ensureWooWebhooks(creds, deliveryUrl, creds.webhookSecret, fetchFn);
      await bus.enqueue("maintenance", { task: "reconcile-woo", connectionId: conn.id });
      return { connectionId: conn.id, webhooks: hooks };
    });

    admin.get("/admin/connections", async () => {
      const rows = await db.query.connection.findMany();
      // Nunca devolve credenciais.
      return rows.map(({ credentialsEnc: _c, ...r }) => r);
    });

    admin.get("/admin/sync-log", async (req) => {
      const q = z
        .object({ status: z.enum(schema.jobStatus.enumValues).optional(), limit: z.coerce.number().max(500).default(100) })
        .parse(req.query);
      return db
        .select()
        .from(schema.syncLog)
        .where(q.status ? eq(schema.syncLog.status, q.status) : undefined)
        .orderBy(desc(schema.syncLog.createdAt))
        .limit(q.limit);
    });

    /** Botão "Reprocessar": devolve um job que falhou para a fila. */
    admin.post<{ Params: { queue: string; jobId: string } }>("/admin/jobs/:queue/:jobId/retry", async (req, reply) => {
      const queue = z.enum(Object.values(QUEUES) as [QueueName, ...QueueName[]]).parse(req.params.queue);
      const job = await bus.queue(queue).getJob(req.params.jobId);
      if (!job) return reply.status(404).send({ error: "job não encontrado" });
      if (!(await job.isFailed())) return reply.status(409).send({ error: "o job não está em falha" });
      await job.retry("failed");
      return { ok: true };
    });

    /** Vincula SKUs a anúncios existentes no ML pelo SKU do vendedor. */
    admin.post("/admin/link-by-sku", async (req) => {
      const body = z.object({ tenantId: z.string().uuid(), mlConnectionId: z.string().uuid() }).parse(req.body);
      const skus = await db.select({ id: schema.sku.id }).from(schema.sku).where(and(eq(schema.sku.tenantId, body.tenantId)));
      for (const s of skus) await bus.enqueue("catalog", { connectionId: body.mlConnectionId, skuId: s.id, action: "link-by-sku" });
      return { enqueued: skus.length };
    });
  });

  return app;
}

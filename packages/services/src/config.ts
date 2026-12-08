import { z } from "zod";

const Env = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  HUB_MASTER_KEY: z.string().refine((v) => Buffer.from(v, "base64").length === 32, "precisa ter 32 bytes em base64"),
  PUBLIC_API_URL: z.string().url(),
  ML_CLIENT_ID: z.string().min(1),
  ML_CLIENT_SECRET: z.string().min(1),
  ML_AUTH_BASE: z.string().url().default("https://auth.mercadolivre.com.br"),
  ML_API_BASE: z.string().url().default("https://api.mercadolibre.com"),
  /** Token das rotas /admin até o painel ter login próprio. */
  ADMIN_TOKEN: z.string().min(24, "use ao menos 24 caracteres"),
  PORT: z.coerce.number().default(3000),
});
export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Configuração inválida: ${issues}`);
  }
  return parsed.data;
}

export const mlAppConfig = (c: Config) => ({
  clientId: c.ML_CLIENT_ID,
  clientSecret: c.ML_CLIENT_SECRET,
  redirectUri: `${c.PUBLIC_API_URL.replace(/\/$/, "")}/oauth/mercadolivre/callback`,
  authBase: c.ML_AUTH_BASE,
  apiBase: c.ML_API_BASE,
});

import { createDb } from "@hub/core/db";
import { createRedis, JobBus } from "@hub/jobs";
import { loadConfig } from "@hub/services";
import { buildApp } from "./app.js";

const cfg = loadConfig();
const redis = createRedis(cfg.REDIS_URL);
const app = buildApp({ cfg, db: createDb(cfg.DATABASE_URL), bus: new JobBus(redis), redis });

await app.listen({ port: cfg.PORT, host: "0.0.0.0" });

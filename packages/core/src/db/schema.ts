/**
 * Modelo canônico do HUB.
 *
 * Toda tabela de negócio tem tenant_id: o HUB nasce multi-loja, mesmo que no
 * MVP só a Staker use. Nenhum conector conversa com outro diretamente; todos
 * leem e gravam aqui.
 */
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  numeric,
  timestamp,
  jsonb,
  boolean,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const tenantId = () =>
  uuid("tenant_id")
    .notNull()
    .references(() => tenant.id);

export const connectorType = pgEnum("connector_type", ["woocommerce", "mercadolivre"]);
export const connectionRole = pgEnum("connection_role", ["origem", "canal"]);
export const connectionStatus = pgEnum("connection_status", [
  "ativa",
  "reautorizar",
  "erro",
  "desativada",
]);
export const orderStatus = pgEnum("order_status", [
  "pendente",
  "pago",
  "faturado",
  "enviado",
  "entregue",
  "cancelado",
]);
export const jobStatus = pgEnum("job_status", [
  "pendente",
  "processando",
  "sucesso",
  "falha_retry",
  "falha_acao", // erro de validação: precisa de ação humana, não repete
  "morto", // esgotou as tentativas
]);

export const tenant = pgTable("tenant", {
  id: id(),
  name: text("name").notNull(),
  plan: text("plan").notNull().default("interno"),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

/** Uma conta conectada (loja Woo ou conta de vendedor do ML). Credenciais sempre cifradas. */
export const connection = pgTable(
  "connection",
  {
    id: id(),
    tenantId: tenantId(),
    type: connectorType("type").notNull(),
    role: connectionRole("role").notNull(),
    name: text("name").notNull(),
    status: connectionStatus("status").notNull().default("ativa"),
    /** ID da conta no sistema externo (ex.: user_id do vendedor no ML). */
    externalAccountId: text("external_account_id"),
    /** JSON cifrado com AES-256-GCM (ver crypto.ts). */
    credentialsEnc: text("credentials_enc"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    settings: jsonb("settings").notNull().default({}),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("connection_type_account_uq").on(t.type, t.externalAccountId)],
);

export const product = pgTable(
  "product",
  {
    id: id(),
    tenantId: tenantId(),
    title: text("title").notNull(),
    description: text("description"),
    brand: text("brand"),
    category: text("category"),
    attributes: jsonb("attributes").notNull().default({}),
    images: jsonb("images").$type<string[]>().notNull().default([]),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("product_tenant_idx").on(t.tenantId)],
);

/** Unidade vendável. O código SKU é a chave de casamento entre origem e canais. */
export const sku = pgTable(
  "sku",
  {
    id: id(),
    tenantId: tenantId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => product.id),
    code: text("code").notNull(),
    gtin: text("gtin"),
    variationAttributes: jsonb("variation_attributes").notNull().default({}),
    weightGrams: integer("weight_grams"),
    dimensionsCm: jsonb("dimensions_cm").$type<{ length: number; width: number; height: number }>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("sku_tenant_code_uq").on(t.tenantId, t.code)],
);

export const inventory = pgTable(
  "inventory",
  {
    id: id(),
    tenantId: tenantId(),
    skuId: uuid("sku_id")
      .notNull()
      .references(() => sku.id),
    location: text("location").notNull().default("principal"),
    available: integer("available").notNull().default(0),
    reserved: integer("reserved").notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("inventory_sku_location_uq").on(t.skuId, t.location)],
);

export const price = pgTable(
  "price",
  {
    id: id(),
    tenantId: tenantId(),
    skuId: uuid("sku_id")
      .notNull()
      .references(() => sku.id),
    /** "base" vem da origem; listas de canal ("ml") são calculadas por regra. */
    list: text("list").notNull().default("base"),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    saleAmount: numeric("sale_amount", { precision: 12, scale: 2 }),
    saleStartsAt: timestamp("sale_starts_at", { withTimezone: true }),
    saleEndsAt: timestamp("sale_ends_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("price_sku_list_uq").on(t.skuId, t.list)],
);

/** Regra de preço por canal. Escopo: global (skuId nulo) ou por SKU. */
export const priceRule = pgTable("price_rule", {
  id: id(),
  tenantId: tenantId(),
  connectionId: uuid("connection_id")
    .notNull()
    .references(() => connection.id),
  skuId: uuid("sku_id").references(() => sku.id),
  markupPercent: numeric("markup_percent", { precision: 6, scale: 2 }).notNull().default("0"),
  fixedAmount: numeric("fixed_amount", { precision: 12, scale: 2 }).notNull().default("0"),
  /** Ex.: 0.90 faz o preço terminar em ,90. Nulo = sem arredondamento. */
  roundingEnding: numeric("rounding_ending", { precision: 3, scale: 2 }),
  minAmount: numeric("min_amount", { precision: 12, scale: 2 }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const customer = pgTable("customer", {
  id: id(),
  tenantId: tenantId(),
  name: text("name"),
  /** CPF/CNPJ cifrado (LGPD). */
  documentEnc: text("document_enc"),
  email: text("email"),
  phone: text("phone"),
  addresses: jsonb("addresses").notNull().default([]),
  createdAt: createdAt(),
});

export const order = pgTable(
  "order",
  {
    id: id(),
    tenantId: tenantId(),
    /** Conexão de canal onde o pedido nasceu. */
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connection.id),
    externalId: text("external_id").notNull(),
    status: orderStatus("status").notNull(),
    customerId: uuid("customer_id").references(() => customer.id),
    itemsTotal: numeric("items_total", { precision: 12, scale: 2 }).notNull(),
    shippingTotal: numeric("shipping_total", { precision: 12, scale: 2 }).notNull().default("0"),
    channelFees: numeric("channel_fees", { precision: 12, scale: 2 }).notNull().default("0"),
    currency: text("currency").notNull().default("BRL"),
    placedAt: timestamp("placed_at", { withTimezone: true }).notNull(),
    raw: jsonb("raw"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("order_connection_external_uq").on(t.connectionId, t.externalId)],
);

export const orderItem = pgTable("order_item", {
  id: id(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => order.id),
  skuId: uuid("sku_id").references(() => sku.id),
  externalItemId: text("external_item_id"),
  title: text("title").notNull(),
  quantity: integer("quantity").notNull(),
  unitPrice: numeric("unit_price", { precision: 12, scale: 2 }).notNull(),
});

/**
 * Vínculo entre um registro interno e o ID dele num sistema externo.
 * Ex.: sku 123 <-> ML MLB1234567890 / variação 987. Impede duplicar anúncios e pedidos.
 */
export const externalRef = pgTable(
  "external_ref",
  {
    id: id(),
    tenantId: tenantId(),
    entity: text("entity").notNull(), // product | sku | order | customer
    internalId: uuid("internal_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connection.id),
    externalId: text("external_id").notNull(),
    externalSubId: text("external_sub_id"),
    /** Hash do último estado enviado/recebido, para pular atualizações iguais. */
    lastHash: text("last_hash"),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("external_ref_external_uq").on(t.connectionId, t.entity, t.externalId, t.externalSubId),
    index("external_ref_internal_idx").on(t.entity, t.internalId),
  ],
);

/** Anúncio de um SKU num canal e o estado dele. */
export const channelListing = pgTable(
  "channel_listing",
  {
    id: id(),
    tenantId: tenantId(),
    skuId: uuid("sku_id")
      .notNull()
      .references(() => sku.id),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connection.id),
    listingId: text("listing_id"),
    variationId: text("variation_id"),
    channelCategory: text("channel_category"),
    listingType: text("listing_type"),
    status: text("status").notNull().default("rascunho"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("channel_listing_sku_conn_uq").on(t.skuId, t.connectionId)],
);

/** Evento bruto recebido por webhook. A deduplicação acontece no índice único. */
export const inboundEvent = pgTable(
  "inbound_event",
  {
    id: id(),
    connectionId: uuid("connection_id").references(() => connection.id),
    source: connectorType("source").notNull(),
    topic: text("topic").notNull(),
    resource: text("resource").notNull(),
    dedupKey: text("dedup_key").notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("inbound_event_dedup_uq").on(t.source, t.dedupKey)],
);

/** Histórico de cada job de sincronização: base do painel de status e do Reprocessar. */
export const syncLog = pgTable(
  "sync_log",
  {
    id: id(),
    tenantId: uuid("tenant_id").references(() => tenant.id),
    connectionId: uuid("connection_id").references(() => connection.id),
    queue: text("queue").notNull(),
    jobName: text("job_name").notNull(),
    jobId: text("job_id").notNull(),
    entity: text("entity"),
    entityId: text("entity_id"),
    attempt: integer("attempt").notNull().default(1),
    status: jobStatus("status").notNull(),
    error: text("error"),
    input: jsonb("input"),
    output: jsonb("output"),
    createdAt: createdAt(),
  },
  (t) => [index("sync_log_entity_idx").on(t.entity, t.entityId), index("sync_log_status_idx").on(t.status)],
);

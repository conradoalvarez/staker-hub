# Staker HUB

HUB de integrações entre a loja WooCommerce (origem) e marketplaces (canais), começando pelo Mercado Livre.
Arquitetura e roteiro: ver o documento "HUB de Integrações com Marketplaces: Arquitetura e MVP".

## Estrutura

| Pasta | O que é |
| --- | --- |
| `packages/core` | Modelo canônico (schema Drizzle + migrações), contratos dos conectores, regras de preço e estoque, criptografia, trava distribuída |
| `packages/jobs` | Filas BullMQ, IDs determinísticos e política de retry |
| `packages/services` | Configuração, conexões (credenciais cifradas) e gravação de eventos recebidos |
| `packages/connector-woocommerce` | Cliente REST v3, webhooks assinados, mapeamento para o modelo canônico |
| `packages/connector-mercadolivre` | OAuth com PKCE, renovação de token com trava, notificações, anúncios e pedidos |
| `apps/api` | Fastify: webhooks, OAuth do ML e rotas `/admin` |
| `apps/worker` | Processa as filas `inbound`, `orders`, `stock`, `price`, `catalog` e `maintenance` |

## Rodar localmente

```bash
cp .env.example .env   # preencha HUB_MASTER_KEY, ADMIN_TOKEN e as chaves do app do ML
docker compose up -d postgres redis
pnpm install
pnpm --filter @hub/core migrate
pnpm dev:api      # porta 3000
pnpm dev:worker
```

Testes: `pnpm test`. O teste de ponta a ponta roda quando `E2E_DATABASE_URL` e `E2E_REDIS_URL` estão definidas
(ele limpa o banco indicado, então use um banco só de teste).

## Deploy no Easypanel (projeto `stakerhub`)

Serviços: Postgres 16, Redis 7 (com `maxmemory-policy noeviction`), e dois apps a partir deste repositório e do `Dockerfile`:

- **api**: comando padrão da imagem (aplica migrações e sobe na porta 3000). Domínio `api.ekon.com.br`.
- **worker**: comando `pnpm --filter @hub/worker start`. Sem domínio.

As duas recebem as variáveis do `.env.example`. O painel (próxima etapa) fica em `app.ekon.com.br`.

### Cloudflare (`ekon.com.br`)

- `app` e `api` como registros apontando para o servidor do Easypanel, com proxy ligado e SSL "Full (strict)".
- Regra de cache "Bypass" para `api.ekon.com.br/*`.
- Os POSTs do ML e do Woo em `/webhooks/*` não podem cair em desafio: crie uma regra WAF de "Skip" (Bot Fight Mode, Super Bot Fight Mode e rate limiting) para o caminho `/webhooks/`.

## Conectar as contas

1. Criar a loja no HUB: `POST /admin/tenants {"name":"Staker"}` com `Authorization: Bearer $ADMIN_TOKEN`.
2. Na loja Woo, criar uma chave REST com permissão de leitura e escrita. Depois:
   `POST /admin/connections/woocommerce {"tenantId","baseUrl","consumerKey","consumerSecret"}`.
   O HUB cria os webhooks na loja e agenda a importação do catálogo.
3. No [DevCenter do ML](https://developers.mercadolivre.com.br/devcenter), configurar o app:
   - Redirect URI: `{PUBLIC_API_URL}/oauth/mercadolivre/callback`
   - URL de notificações: `{PUBLIC_API_URL}/webhooks/mercadolivre`
   - Tópicos: `orders_v2`, `items`, `shipments`, `items_prices`
   - Escopo `offline_access` e PKCE ligados
4. Abrir no navegador `{PUBLIC_API_URL}/oauth/mercadolivre/start?tenantId=...&key=$ADMIN_TOKEN` e autorizar com a conta de vendedor.
5. Vincular os anúncios existentes pelo SKU: `POST /admin/link-by-sku {"tenantId","mlConnectionId"}`.

Acompanhar: `GET /admin/sync-log?status=falha_acao` e reprocessar com `POST /admin/jobs/{fila}/{jobId}/retry`.

## Premissas

As decisões tomadas sem confirmação estão em [`docs/premissas.md`](docs/premissas.md).

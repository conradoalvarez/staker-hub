# Premissas do MVP

Decisões tomadas sem resposta confirmada. Cada uma está marcada no código com o número (ex.: `premissa P3`).
Se alguma estiver errada, é só avisar e ajustamos.

| # | Premissa | Onde pesa | Como confirmar |
| --- | --- | --- | --- |
| P1 | A Staker já pode ter anúncios no ML. O MVP vincula anúncios existentes pelo SKU do vendedor; a publicação de anúncios novos vem no próximo PR. | `catalog` / `link-by-sku` | Quantos anúncios ativos existem hoje no ML |
| P2 | Todo produto ou variação que vai para o ML tem SKU preenchido no Woo, igual ao SKU do vendedor no anúncio (`SELLER_SKU` ou `seller_custom_field`). Item sem SKU é ignorado. | Importação e vínculo | Conferir uma amostra de anúncios |
| P3 | O pedido do ML entra no Woo como pago (`processing`). O próprio Woo baixa o estoque, e o webhook `product.updated` faz o HUB propagar o novo saldo. Cancelado no Woo devolve o estoque. | `orders` | Configuração "Gerenciar estoque" ligada na loja |
| P4 | O peso no Woo está em kg. | Mapeamento de SKU | WooCommerce > Configurações > Produtos |
| P5 | Só estoque próprio: sem Full e sem estoque distribuído. O envio de estoque usa `PUT /items` por variação. Antes de produção, conferir o modelo User Products do ML. | `pushStock` / `pushPrice` | Se a Staker usa Full ou Flex |
| P6 | Frete do pedido entra no Woo como 0 e a nota fiscal continua sendo emitida pelo fluxo atual da loja. Custo do frete (`/shipments`) entra na Fase 2. | `toCanonicalOrder` | Quem emite a NF das vendas do ML |
| P7 | Preço enviado ao ML = preço promocional do Woo quando vigente, senão o preço normal, com a regra do canal aplicada. Promoções nativas do ML não são usadas. | `price` | — |
| P8 | Limites de envio ao ML começam conservadores (estoque 5/s, preço 3/s, catálogo 2/s, pedidos 5/s) porque o ML não publica números. Ajustar pelos 429 medidos. | `apps/worker/src/main.ts` | Medir em produção |
| P9 | Do comprador guardamos só o nome. CPF/CNPJ e endereço (dados de faturamento do ML) ficam para quando a NF for integrada. | LGPD | — |
| P10 | Até o painel existir, as rotas `/admin` usam um token fixo (`ADMIN_TOKEN`). | API | — |
| P11 | O formato da resposta de `GET /missed_feeds` foi assumido como `{ messages: [...] }`; conferir com uma chamada real. | `ml-missed-feeds` | Primeira execução em produção |
| P12 | O painel fica em `app.ekon.com.br` e a API (webhooks e OAuth) em `api.ekon.com.br`, separados para o painel poder ter login e cache próprios sem afetar os webhooks. | Deploy e app do ML | Confirmar o subdomínio da API |

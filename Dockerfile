# Uma imagem para api e worker; o Easypanel escolhe o comando de cada serviço.
FROM node:22-slim
ENV NODE_ENV=production PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY packages/jobs/package.json packages/jobs/
COPY packages/services/package.json packages/services/
COPY packages/connector-woocommerce/package.json packages/connector-woocommerce/
COPY packages/connector-mercadolivre/package.json packages/connector-mercadolivre/
# tsx roda o TypeScript direto; por isso as devDependencies entram na imagem.
RUN pnpm install --frozen-lockfile --prod=false
COPY . .
USER node
EXPOSE 3000
# API: aplica migrações e sobe. Worker: CMD ["pnpm","--filter","@hub/worker","start"]
CMD ["sh", "-c", "pnpm --filter @hub/core migrate && pnpm --filter @hub/api start"]

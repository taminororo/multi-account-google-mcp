# HTTP モード(Claude.ai カスタムコネクタ)用のイメージ。手順は docs/deploy.md を参照。
# 秘密情報(store.json・暗号鍵)はイメージに入れない。データはボリューム、鍵はファイルのマウントで渡す。

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    MAGM_DATA_DIR=/data \
    MAGM_KEY_FILE=/run/secrets/magm_key \
    MAGM_HTTP_HOST=0.0.0.0 \
    MAGM_HTTP_PORT=8787
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
# 公式イメージに入っている非 root ユーザー(uid 1000)で動かす
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--http"]

# FORM / 3D Studio — 後日のサーバー稼働用。ビルド工程はなく、実行時依存だけを入れる。
FROM node:22-slim

ENV NODE_ENV=production \
    FORM_HOST=0.0.0.0 \
    FORM_PORT=8787 \
    FORM_DATA_DIR=/data

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY shared ./shared
COPY web ./web

# 作品データ (SQLite) はボリュームへ。アプリは root 以外で動かす。
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]

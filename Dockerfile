# 松江・出雲バスナビ - Google Cloud Run 向け超軽量コンテナ
FROM node:20-alpine

WORKDIR /app

# 本番依存パッケージのみインストール（レイヤーキャッシュ活用）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# アプリケーション本体と事前パース済み GTFS データをコピー
COPY server.js index.html app.js style.css gtfs_data.js manifest.json sw.js ./
COPY lib ./lib

ENV NODE_ENV=production
ENV PORT=8080

# セキュリティのため非 root ユーザーで実行
USER node

EXPOSE 8080

CMD ["node", "server.js"]

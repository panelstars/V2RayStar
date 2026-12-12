FROM node:20-bookworm-slim

WORKDIR /app
ENV PORT=7860 NODE_ENV=production

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js panel.html ./

EXPOSE 7860
CMD ["node", "server.js"]

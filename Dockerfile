FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY worker.js ./worker.js

USER node
EXPOSE 8080
CMD ["node", "worker.js"]
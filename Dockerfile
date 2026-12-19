FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/ ./src/
COPY public/ ./public/
COPY scripts/account.js ./scripts/account.js
COPY course-materials/ ./course-materials/

ENV NODE_ENV=production \
    KNOWLEDGE_HOST=0.0.0.0 \
    PORT=8001 \
    KNOWLEDGE_DB_PATH=/data/knowledge.sqlite3 \
    HF_HOME=/data/huggingface \
    COURSCEDO_SECURE_COOKIES=1

EXPOSE 8001
CMD ["node", "src/start.js"]

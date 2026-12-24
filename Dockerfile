# Yume-Stream demo image: Node.js 24, ffmpeg (libx264 + libopus), Chromium.
# Build:  docker build -t yume-stream .
# Run:    docker run --rm -p 8080:8080 -p 8081:8081 yume-stream
# Open:   http://localhost:8081
# Checks: docker run --rm yume-stream npm test

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    ffmpeg \
    fonts-dejavu-core \
    openssl \
  && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium
ENV HOST=0.0.0.0
ENV PORT=8080
ENV PAGE_PORT=8081

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/
RUN npm ci

COPY . .
RUN npm run build

EXPOSE 8080 8081

CMD ["node", "examples/test-server/server.mjs", "--host"]

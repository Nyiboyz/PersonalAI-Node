# PersonalAI Node v3.3 — includes Chromium for Playwright browser tools.
# Slim alternative: build with --build-arg INSTALL_BROWSER=0 and a node base
# via BASE_IMAGE=node:22-bookworm-slim (browser tools then need
# BROWSER_WS_ENDPOINT pointing at a remote Playwright server).
ARG BASE_IMAGE=mcr.microsoft.com/playwright:v1.49.0-noble
FROM ${BASE_IMAGE}
WORKDIR /app
ARG INSTALL_BROWSER=1
COPY package.json ./
RUN if [ "$INSTALL_BROWSER" = "1" ]; then npm install --omit=dev playwright@1.49.0; fi
COPY src ./src
COPY public ./public
RUN mkdir -p /data && chown -R pwuser:pwuser /app /data 2>/dev/null || chown -R node:node /app /data || true
ENV DATA_DIR=/data PORT=8787 HOST=0.0.0.0 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]

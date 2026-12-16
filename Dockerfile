# PersonalAI Node v3.4 — SLIM by default (main app never blocked by Chromium).
# Browser tools run in the OPTIONAL separate "browser" compose profile
# service; the slim app talks to it via BROWSER_WS_ENDPOINT using the small
# playwright-core client (no Chromium download in this image).
# Full bundled-Chromium build is opt-in only:
#   --build-arg BASE_IMAGE=mcr.microsoft.com/playwright:v1.49.0-noble --build-arg INSTALL_BROWSER=1
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}
WORKDIR /app
ARG INSTALL_BROWSER=0
COPY package.json ./
RUN if [ "$INSTALL_BROWSER" = "1" ]; then npm install --omit=dev playwright@1.49.0; \
    else npm install --omit=dev playwright-core@1.49.0; fi \
 && npm cache clean --force
COPY src ./src
COPY public ./public
COPY plugins ./plugins
RUN mkdir -p /data && chown -R pwuser:pwuser /app /data 2>/dev/null || chown -R node:node /app /data || true
ENV DATA_DIR=/data PORT=8787 HOST=0.0.0.0 PLUGINS_DIR=/app/plugins PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]

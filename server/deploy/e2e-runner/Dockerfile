FROM node:24.22.1-bookworm-slim

WORKDIR /opt/multica-e2e
ENV E2E_TELEMETRY_DISABLED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/multica-browsers

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
    && ./node_modules/.bin/e2e-web install chromium --with-deps \
    && apt-get update \
    && apt-get install -y --no-install-recommends scrot xauth xvfb \
    && rm -rf /var/lib/apt/lists/* /root/.npm

COPY e2e.config.ts native.config.ts fixture.mjs desktop-preview.sh ./
COPY tests ./tests
RUN chown -R node:node /opt/multica-e2e
USER node

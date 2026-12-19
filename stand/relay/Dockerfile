# Relay for the local stand. The build context is apps/relay/dist/bundle (pnpm --filter @flow/relay run bundle),
# which carries stand/runtime/package.json and its lockfile.
# The base image comes from versions.json through stand.mjs, never a floating tag.
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS deps
WORKDIR /opt/flow-relay
COPY package.json package-lock.json ./
# Exact versions and integrity from the lockfile; no install scripts run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node -e "new (require('better-sqlite3'))(':memory:').close()"

FROM ${NODE_IMAGE}
WORKDIR /opt/flow-relay
COPY --from=deps /opt/flow-relay/node_modules ./node_modules
COPY relay.cjs ./
COPY migrations ./migrations
# The relay owns its FLOW_HOME. A separate user keeps it away from the n8n secrets.
RUN mkdir -p /var/lib/flow-relay && chown 10001:10001 /var/lib/flow-relay && chmod 0700 /var/lib/flow-relay
USER 10001:10001
ENV NODE_ENV=production FLOW_HOME=/var/lib/flow-relay FLOW_MIGRATIONS=/opt/flow-relay/migrations
ENTRYPOINT ["node", "/opt/flow-relay/relay.cjs"]

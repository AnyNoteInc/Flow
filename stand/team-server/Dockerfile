# Team core for the local stand. The build context is apps/team-server/dist/bundle (pnpm --filter @flow/team-server run bundle),
# which carries stand/runtime/package.json and its lockfile.
# The base image comes from versions.json through stand.mjs, never a floating tag.
ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS deps
WORKDIR /opt/flow-team
COPY package.json package-lock.json ./
# Exact versions and integrity from the lockfile; no install scripts run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node -e "new (require('better-sqlite3'))(':memory:').close()"

FROM ${NODE_IMAGE}
WORKDIR /opt/flow-team
COPY --from=deps /opt/flow-team/node_modules ./node_modules
COPY team.cjs ./
COPY migrations ./migrations
# The team core owns its FLOW_HOME. Its own user keeps it away from the relay and n8n secrets.
RUN mkdir -p /var/lib/flow-team && chown 10002:10002 /var/lib/flow-team && chmod 0700 /var/lib/flow-team
USER 10002:10002
ENV NODE_ENV=production FLOW_HOME=/var/lib/flow-team FLOW_MIGRATIONS=/opt/flow-team/migrations
ENTRYPOINT ["node", "/opt/flow-team/team.cjs"]

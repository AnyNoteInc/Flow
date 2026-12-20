# Shared Turborepo cache for the local stand (S5-12). The build context is
# apps/turbo-cache/dist/bundle (pnpm --filter @flow/turbo-cache run bundle): one file, no dependencies.
# The base image comes from versions.json through stand.mjs, never a floating tag.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
WORKDIR /opt/flow-turbo-cache
COPY turbo-cache.cjs ./
# The cache owns its FLOW_HOME. Its own user keeps it away from the other services' secrets.
RUN mkdir -p /var/lib/flow-turbo-cache && chown 10004:10004 /var/lib/flow-turbo-cache && chmod 0700 /var/lib/flow-turbo-cache
USER 10004:10004
ENV NODE_ENV=production FLOW_HOME=/var/lib/flow-turbo-cache
ENTRYPOINT ["node", "/opt/flow-turbo-cache/turbo-cache.cjs"]

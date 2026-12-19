# Agent machine for the local stand. The build context is apps/agent-host/dist/bundle
# (pnpm --filter @flow/agent-host run bundle): one file and the recorded transcript, no
# dependencies to install. The base image comes from versions.json through stand.mjs.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
WORKDIR /opt/flow-agent
COPY agent-host.cjs replay.json ./
# Its own user: the agent machine never shares a home, CODEX_HOME or secrets with the core.
USER 10003:10003
ENV NODE_ENV=production FLOW_HOME=/var/lib/flow-agent FLOW_REPLAY=/opt/flow-agent/replay.json
ENTRYPOINT ["node", "/opt/flow-agent/agent-host.cjs"]

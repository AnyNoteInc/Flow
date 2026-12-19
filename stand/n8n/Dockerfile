# n8n for the stand with the Flow nodes. The build context is packages/n8n-nodes-flow/dist;
# the base image comes from versions.json through stand.mjs.
ARG N8N_IMAGE
FROM ${N8N_IMAGE}
COPY --chown=root:root extensions /opt/flow-nodes

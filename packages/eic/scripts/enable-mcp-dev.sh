#!/usr/bin/env bash
# Run with an authorized GCP account after the CMS image/migrations are ready.
set -euo pipefail

MCP_PROJECT=mimetic-sweep-456508-k4
MCP_SERVICE=eic-info-cms-dev
MCP_REGION=asia-east1
MCP_SECRET=CMS_MCP_TRANSACTION_SECRET_DEV

MCP_SERVICE_ACCOUNT=$(gcloud run services describe "$MCP_SERVICE" \
  --project="$MCP_PROJECT" --region="$MCP_REGION" \
  --format='value(spec.template.spec.serviceAccountName)')
test -n "$MCP_SERVICE_ACCOUNT"

# Never rotate an existing transaction key on a routine deployment.
MCP_EXISTING_SECRET=$(gcloud secrets list --project="$MCP_PROJECT" \
  --filter="name:$MCP_SECRET" --format='value(name.basename())')
if ! printf '%s\n' "$MCP_EXISTING_SECRET" | grep -Fxq "$MCP_SECRET"; then
  openssl rand -hex 48 | tr -d '\n' | gcloud secrets create "$MCP_SECRET" \
    --project="$MCP_PROJECT" --replication-policy=automatic --data-file=-
fi

# Only grant access to this one secret, not all secrets in the project.
gcloud secrets add-iam-policy-binding "$MCP_SECRET" --project="$MCP_PROJECT" \
  --member="serviceAccount:$MCP_SERVICE_ACCOUNT" \
  --role=roles/secretmanager.secretAccessor --condition=None --quiet

gcloud run services update "$MCP_SERVICE" \
  --project="$MCP_PROJECT" --region="$MCP_REGION" \
  --update-secrets="MCP_OAUTH_TRANSACTION_SECRET=$MCP_SECRET:latest" \
  --update-env-vars='^|^MCP_ENABLED=true|MCP_WRITE_ENABLED=true|MCP_AI_TOOLS_ENABLED=true|MCP_PUBLIC_URL=https://cms-dev.e-info.org.tw/mcp|MCP_OAUTH_ISSUER=https://cms-dev.e-info.org.tw|MCP_DCR_ENABLED=true|MCP_DCR_ALLOWED_REDIRECT_URIS=https://chatgpt.com/connector_platform_oauth_redirect,https://claude.ai/api/mcp/auth_callback|MCP_CIMD_ALLOWED_CLIENTS=https://chatgpt.com/oauth/client.json,https://chatgpt.com/oauth/codex/client.json,https://claude.ai/oauth/mcp-oauth-client-metadata,https://claude.ai/oauth/claude-code-client-metadata' \
  --quiet

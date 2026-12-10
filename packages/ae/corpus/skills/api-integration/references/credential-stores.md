# Credential Stores & Auth Setup Reference

Secrets never enter LLM context, repo files, CLI argv, or Blink documents. `ae api` resolves tokens strictly at request time inside the CLI process from one of three declarative backends (`--credential-ref`).

## Supported `--credential-ref` Formats

| Backend | Reference Syntax | Best For |
|---|---|---|
| OS Keychain | `keychain:<service>/<account>` or `keychain:<account>` (defaults service to `ae-api`) | Interactive developer machines (macOS/Linux/Windows) |
| Environment Variable | `env:<VAR_NAME>` | CI runners, containers, direnv/vault shells |
| 1Password CLI | `op://<vault>/<item>/<field>` | Teams already using 1Password biometric/CLI auth |

## Storing & Verifying Secrets Out-of-Band

Have the user run the secret command directly in their terminal (never paste tokens into chat):

```bash
# macOS Keychain / Linux secret-tool / Windows DPAPI
read -r -s TOKEN && printf '%s' "$TOKEN" | ae api secret set confluence && unset TOKEN

# Check availability without exposing the value
ae api secret check confluence --json
```

### Platform Details

- **macOS (`darwin`):** Uses `/usr/bin/security` interactive stdin (`-i`) with `-X <hex>` so tokens never appear in `ps` process listings.
- **Linux (`linux`):** Uses `secret-tool lookup` / `secret-tool store` (package `libsecret-tools`) with a running Secret Service keyring.
- **Windows (`win32`):** Uses PowerShell `ProtectedData::Protect(..., 'CurrentUser')` DPAPI storage under `%LOCALAPPDATA%\ae\secrets\` reading strictly via stdin.
- **1Password (`op://`):** Invokes `op read op://<vault>/<item>/<field>` directly; sign in with `op signin`.
- **Environment (`env:VAR`):** Export in shell or CI environment (`export CONFLUENCE_PAT=...`); never commit `.env` files with real tokens.

## Common Service Recipes

### Confluence / Jira Data Center (Internal Server, PAT Bearer)
```bash
ae api register confluence \
  --url https://confluence.corp.internal/rest/api \
  --auth bearer \
  --credential-ref keychain:ae-api/confluence \
  --ca-cert /etc/ssl/certs/corp-root-ca.pem \
  --endpoint /content/search --endpoint /content/{id}
```

### Atlassian Cloud (Confluence / Jira Cloud, Basic Auth)
```bash
ae api register jira-cloud \
  --url https://acme.atlassian.net/rest/api/3 \
  --auth basic \
  --username alice@acme.com \
  --credential-ref keychain:ae-api/jira-cloud \
  --endpoint /search/jql --endpoint /issue/{key}
```

### Custom Header API Key (e.g., Internal Gateway / SonarQube)
```bash
ae api register internal-gateway \
  --url https://api.internal.corp/v1 \
  --auth header --auth-header X-Api-Key \
  --credential-ref env:INTERNAL_GATEWAY_KEY
```

## Blink Notebook Scoping

- `--scope user` (default): stores `integrations/<name>.md` and `integrations/<name>/<slug>.md` in Blink notebook `ae/integrations` plus `<aeHome>/integrations/<name>.json` (`0o600`).
- `--scope project`: stores into the current repo's Blink notebook (`project/<repo-id>`) plus `<aeHome>/projects/<repo-id>/integrations/<name>.json` (`0o600`).
- Blink writes always pass through AE's pre-write secret scanner (`E_SECRET`) so accidentally pasted tokens fail closed.

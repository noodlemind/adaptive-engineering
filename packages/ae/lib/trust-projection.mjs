import { BlinkClientError, createBlinkClient } from './blink-client.mjs';
import { blinkProjectNotebook, configuredBlinkHome } from './knowledge/blink-store.mjs';

export const TRUST_PROJECTION_PREFIX = 'trust';

/** Canonical relative Blink notebook path for a workspace's read-only trust status page. */
export function trustProjectionPagePath(projectId) {
  return `${TRUST_PROJECTION_PREFIX}/${projectId}.md`;
}

/** Render a read-only Markdown view of local trust status for optional Blink projection. */
export function renderTrustProjection(status) {
  const authorityMode = status.authority?.mode || 'unavailable';
  const authorityDir = status.authority?.directory || 'unavailable';
  return [
    `# Workspace Trust: ${status.id}`,
    '',
    '> Read-only Blink projection of local AE trust state (`~/.ae/trust-index/`).',
    '> Editing this page never grants or revokes workspace trust; run `ae trust approve` or `ae trust revoke` locally.',
    '',
    `- **Project:** \`${status.project}\``,
    `- **Project ID:** \`${status.id}\``,
    `- **State:** \`${status.state}\``,
    `- **Trusted:** \`${Boolean(status.trusted)}\``,
    `- **Digest:** \`${status.digest || 'none'}\``,
    `- **Approved Digest:** \`${status.approvedDigest || 'none'}\``,
    `- **Approved At:** \`${status.approvedAt || 'none'}\``,
    `- **Authority Mode:** \`${authorityMode}\``,
    `- **Authority Directory:** \`${authorityDir}\``,
    `- **Local Store:** \`${status.store}\``,
    `- **Reason:** ${status.reason || 'none'}`,
    '',
  ].join('\n');
}

/**
 * Project trust status to Blink as a fail-soft, read-only mirror when Blink is configured.
 * Local `~/.ae/trust-index/<project-id>.yaml` remains sole authoritative trust state.
 */
export function projectTrustToBlink(status, options = {}) {
  const pagePath = trustProjectionPagePath(status.id);
  let client = options.blinkClient || null;
  if (!client) {
    const blinkHome = configuredBlinkHome(options.blinkHome);
    if (!blinkHome) {
      return { projected: false, skipped: true, path: pagePath, reason: 'blink-not-configured' };
    }
    client = createBlinkClient({
      blinkBin: options.blinkBin,
      blinkHome,
      notebook: blinkProjectNotebook(status.project, { override: options.notebook, repoId: status.id }),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
  }

  try {
    const receipt = client.putPage({
      path: pagePath,
      content: renderTrustProjection(status),
    });
    return {
      projected: true,
      path: pagePath,
      ...(receipt?.rev !== undefined ? { rev: receipt.rev } : {}),
    };
  } catch (err) {
    return {
      projected: false,
      path: pagePath,
      error: err?.message || String(err),
      ...(err instanceof BlinkClientError && err.code ? { code: err.code } : {}),
    };
  }
}

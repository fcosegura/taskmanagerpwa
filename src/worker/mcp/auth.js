import { sha256HexOfUtf8 } from '../../d1-field-crypto.js';

export const MCP_TOKEN_PREFIX = 'tm_';
const MCP_TOKEN_REGEX = /^tm_[0-9a-f]{64}$/i;

export function isValidMcpTokenFormat(token) {
  return typeof token === 'string' && MCP_TOKEN_REGEX.test(token);
}

export async function generateMcpToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const rawToken = `${MCP_TOKEN_PREFIX}${hex}`;
  const tokenHash = await sha256HexOfUtf8(rawToken);
  const tokenPrefix = rawToken.slice(0, 11);
  return { rawToken, tokenHash, tokenPrefix };
}

export function extractBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export async function authenticateMcpRequest(request, env, ctx) {
  const rawToken = extractBearerToken(request);
  if (/^oa_[a-f0-9]{64}$/.test(rawToken)) {
    const row = await env.DB.prepare(
      `SELECT t.id, t.user_id FROM mcp_oauth o JOIN mcp_tokens t ON t.id = o.id
       WHERE o.access_hash = ? AND o.issuer = ? AND o.expires > ? AND t.revoked_at IS NULL`
    ).bind(await sha256HexOfUtf8(rawToken), new URL(request.url).origin, Math.floor(Date.now() / 1000)).first();
    if (!row) return null;
    await env.DB.prepare('UPDATE mcp_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').bind(row.id).run();
    return { tokenId: row.id, userId: row.user_id, scopedProfileId: null };
  }
  if (!isValidMcpTokenFormat(rawToken)) return null;

  const tokenHash = await sha256HexOfUtf8(rawToken);
  const row = await env.DB.prepare(
    'SELECT id, user_id, profile_id FROM mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL'
  ).bind(tokenHash).first();

  if (!row?.user_id) return null;

  const touch = env.DB.prepare(
    'UPDATE mcp_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?'
  ).bind(row.id).run().catch(() => {});

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(touch);
  } else {
    await touch;
  }

  return {
    tokenId: row.id,
    userId: row.user_id,
    scopedProfileId: typeof row.profile_id === 'string' && row.profile_id.trim() ? row.profile_id.trim() : null,
  };
}

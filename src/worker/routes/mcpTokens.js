import { json } from '../http.js';
import { encryptField, decryptField } from '../../d1-field-crypto.js';
import { generateMcpToken } from '../mcp/auth.js';

const MAX_TOKENS_PER_USER = 20;

function sanitizeTokenName(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/\s+/g, ' ').slice(0, 60);
}

export async function handleMcpTokenRoutes({ request, path, env, userId, dataKey }) {
  if (request.method === 'GET' && path === '/mcp-tokens') {
    const { results } = await env.DB.prepare(
      'SELECT id, name, token_prefix, profile_id, created_at, last_used_at FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC'
    ).bind(userId).all();

    const tokens = [];
    for (const row of results || []) {
      const decName = await decryptField(dataKey, row.name);
      tokens.push({
        id: row.id,
        name: typeof decName === 'string' && decName ? decName : 'Token MCP',
        tokenPrefix: row.token_prefix,
        profileId: row.profile_id || null,
        createdAt: row.created_at || null,
        lastUsedAt: row.last_used_at || null,
      });
    }
    return json({ tokens });
  }

  if (request.method === 'POST' && path === '/mcp-tokens') {
    let body = null;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'invalid_body' }, { status: 400 });
    }

    const name = sanitizeTokenName(body?.name);
    if (!name) {
      return json({ error: 'El nombre del token es obligatorio.' }, { status: 400 });
    }

    const countRow = await env.DB.prepare(
      'SELECT COUNT(*) AS total FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL'
    ).bind(userId).first();
    if (Number(countRow?.total || 0) >= MAX_TOKENS_PER_USER) {
      return json(
        { error: `Límite alcanzado: máximo ${MAX_TOKENS_PER_USER} tokens activos.` },
        { status: 400 }
      );
    }

    let profileId = null;
    if (typeof body?.profileId === 'string' && body.profileId.trim()) {
      const candidate = body.profileId.trim();
      const prof = await env.DB.prepare(
        'SELECT id FROM profiles WHERE id = ? AND user_id = ?'
      ).bind(candidate, userId).first();
      if (!prof?.id) {
        return json({ error: 'Workspace no encontrado.' }, { status: 404 });
      }
      profileId = prof.id;
    }

    const id = crypto.randomUUID();
    const { rawToken, tokenHash, tokenPrefix } = await generateMcpToken();
    const encName = await encryptField(dataKey, name);

    await env.DB.prepare(
      'INSERT INTO mcp_tokens (id, user_id, name, token_hash, token_prefix, profile_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, userId, encName, tokenHash, tokenPrefix, profileId).run();

    const created = await env.DB.prepare(
      'SELECT created_at FROM mcp_tokens WHERE id = ?'
    ).bind(id).first();

    return json({
      token: rawToken,
      tokenInfo: {
        id,
        name,
        tokenPrefix,
        profileId,
        createdAt: created?.created_at || new Date().toISOString(),
        lastUsedAt: null,
      },
    }, { status: 201 });
  }

  if (request.method === 'DELETE' && path.startsWith('/mcp-tokens/')) {
    const tokenId = decodeURIComponent(path.slice('/mcp-tokens/'.length)).trim();
    if (!tokenId) {
      return json({ error: 'Token inválido.' }, { status: 400 });
    }
    const existing = await env.DB.prepare(
      'SELECT id FROM mcp_tokens WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
    ).bind(tokenId, userId).first();
    if (!existing) {
      return json({ error: 'Token no encontrado.' }, { status: 404 });
    }
    await env.DB.prepare(
      'DELETE FROM mcp_tokens WHERE id = ? AND user_id = ?'
    ).bind(tokenId, userId).run();

    return json({ success: true, id: tokenId });
  }

  return null;
}

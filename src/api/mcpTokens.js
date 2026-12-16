export async function listMcpTokens() {
  const resp = await fetch('/api/mcp-tokens', {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!resp.ok) throw new Error('No se pudieron cargar los tokens MCP.');
  const data = await resp.json();
  return Array.isArray(data?.tokens) ? data.tokens : [];
}

export async function createMcpToken({ name, profileId = null }) {
  const resp = await fetch('/api/mcp-tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ name, profileId: profileId || null }),
  });
  if (!resp.ok) {
    let message = 'No se pudo crear el token MCP.';
    try {
      const data = await resp.json();
      if (typeof data?.error === 'string') message = data.error;
    } catch {
      // keep default
    }
    throw new Error(message);
  }
  return resp.json();
}

export async function revokeMcpToken(id) {
  const resp = await fetch(`/api/mcp-tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    let message = 'No se pudo revocar el token MCP.';
    try {
      const data = await resp.json();
      if (typeof data?.error === 'string') message = data.error;
    } catch {
      // keep default
    }
    throw new Error(message);
  }
  return resp.json();
}

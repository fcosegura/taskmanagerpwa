import { useEffect, useMemo, useState } from 'react';
import { listMcpTokens, createMcpToken, revokeMcpToken } from '../api/mcpTokens.js';

const modalStyle = {
  width: 'min(480px, 100%)',
  maxWidth: 'calc(100% - 32px)',
  maxHeight: '85vh',
  overflowY: 'auto',
  borderRadius: 'var(--border-radius-lg)',
  padding: 18,
  color: 'var(--color-text-primary)',
};

const inputStyle = {
  width: '100%',
  padding: '8px 10px',
  borderRadius: 10,
  border: '1px solid var(--color-border-tertiary)',
  background: 'var(--color-background-secondary)',
  color: 'var(--color-text-primary)',
  fontSize: 13,
  boxSizing: 'border-box',
};

const secondaryButtonStyle = {
  padding: '7px 12px',
  borderRadius: 10,
  border: '1px solid var(--color-border-tertiary)',
  background: 'var(--color-background-secondary)',
  color: 'var(--color-text-primary)',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
};

function formatDateTime(value) {
  if (!value) return 'Nunca';
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString('es-ES', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function McpTokensModal({ profiles = [], onClose }) {
  const [tokens, setTokens] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState('');
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [createdToken, setCreatedToken] = useState(null);
  const [copiedKey, setCopiedKey] = useState('');

  const mcpUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/mcp';
    return `${window.location.origin}/mcp`;
  }, []);

  const profileNameMap = useMemo(() => {
    const map = new Map();
    for (const p of profiles || []) {
      if (p?.id) map.set(p.id, p.name || p.id);
    }
    return map;
  }, [profiles]);

  useEffect(() => {
    let active = true;
    listMcpTokens()
      .then((list) => {
        if (active) setTokens(list);
      })
      .catch((err) => {
        if (active) setError(err?.message || 'No se pudieron cargar los tokens.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const copyText = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
      }, 2000);
    } catch {
      setError('No se pudo copiar al portapapeles.');
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Escribe un nombre para identificar el token.');
      return;
    }
    setCreating(true);
    setError('');
    try {
      const result = await createMcpToken({ name: trimmed, profileId: profileId || null });
      setCreatedToken({ raw: result.token, info: result.tokenInfo });
      setTokens((prev) => [result.tokenInfo, ...prev]);
      setName('');
    } catch (err) {
      setError(err?.message || 'Error al crear el token.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id) => {
    setRevokingId(id);
    setError('');
    try {
      await revokeMcpToken(id);
      setTokens((prev) => prev.filter((item) => item.id !== id));
      if (createdToken?.info?.id === id) {
        setCreatedToken(null);
      }
    } catch (err) {
      setError(err?.message || 'Error al revocar el token.');
    } finally {
      setRevokingId('');
    }
  };

  const configSnippet = createdToken
    ? JSON.stringify(
        {
          mcpServers: {
            taskmanager: {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${createdToken.raw}`,
              },
            },
          },
        },
        null,
        2,
      )
    : '';

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        className="liquid-glass-modal"
        role="dialog"
        aria-labelledby="mcp-tokens-title"
        onClick={(e) => e.stopPropagation()}
        style={modalStyle}
      >
        <div id="mcp-tokens-title" style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>
          Acceso remoto (MCP)
        </div>
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 14 }}>
          Conecta agentes remotos (Claude, Cursor, Antigravity, etc.) para leer, crear, mover y cerrar tareas.
        </div>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 12,
            border: '1px solid var(--color-border-tertiary)',
            background: 'var(--color-background-secondary)',
            marginBottom: 14,
          }}
        >
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: 4 }}>
            Endpoint MCP (Streamable HTTP)
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <code
              style={{
                flex: 1,
                fontSize: 12,
                wordBreak: 'break-all',
                color: 'var(--color-text-primary)',
              }}
            >
              {mcpUrl}
            </code>
            <button
              type="button"
              onClick={() => copyText('url', mcpUrl)}
              style={secondaryButtonStyle}
            >
              {copiedKey === 'url' ? 'Copiado' : 'Copiar'}
            </button>
          </div>
        </div>

        <form onSubmit={handleCreate} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>Crear nuevo token</div>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ej. Claude Desktop, Cursor, Agente"
            maxLength={60}
            aria-label="Nombre del token MCP"
            style={inputStyle}
          />
          {profiles.length > 1 && (
            <select
              value={profileId}
              onChange={(e) => setProfileId(e.target.value)}
              aria-label="Workspace permitido"
              style={inputStyle}
            >
              <option value="">Todos los workspaces</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  Solo workspace: {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="submit"
            disabled={creating}
            style={{
              padding: '9px 12px',
              borderRadius: 10,
              border: 'none',
              background: 'var(--color-accent)',
              color: '#fff',
              fontSize: 13,
              fontWeight: 600,
              cursor: creating ? 'wait' : 'pointer',
              opacity: creating ? 0.7 : 1,
            }}
          >
            {creating ? 'Generando...' : 'Generar token'}
          </button>
        </form>

        {error && (
          <div
            role="alert"
            style={{
              padding: '8px 10px',
              borderRadius: 10,
              marginBottom: 12,
              fontSize: 12,
              background: 'var(--color-background-danger)',
              color: 'var(--color-text-danger)',
              border: '1px solid var(--color-border-danger)',
            }}
          >
            {error}
          </div>
        )}

        {createdToken && (
          <div
            style={{
              padding: '12px',
              borderRadius: 12,
              marginBottom: 14,
              border: '1px solid var(--color-border-success)',
              background: 'var(--color-background-success)',
              color: 'var(--color-text-primary)',
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
              Token creado — cópialo ahora (no volverá a mostrarse)
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <code
                style={{
                  flex: 1,
                  fontSize: 11,
                  wordBreak: 'break-all',
                  padding: '6px 8px',
                  borderRadius: 8,
                  background: 'var(--color-background-primary)',
                }}
              >
                {createdToken.raw}
              </code>
              <button
                type="button"
                onClick={() => copyText('token', createdToken.raw)}
                style={secondaryButtonStyle}
              >
                {copiedKey === 'token' ? 'Copiado' : 'Copiar'}
              </button>
            </div>
            <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>
              Configuración JSON para cliente MCP:
            </div>
            <pre
              style={{
                margin: 0,
                padding: 8,
                borderRadius: 8,
                fontSize: 11,
                overflowX: 'auto',
                background: 'var(--color-background-primary)',
              }}
            >
              {configSnippet}
            </pre>
            <button
              type="button"
              onClick={() => copyText('config', configSnippet)}
              style={{ ...secondaryButtonStyle, marginTop: 8 }}
            >
              {copiedKey === 'config' ? 'Config copiada' : 'Copiar JSON'}
            </button>
          </div>
        )}

        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
          Tokens activos ({tokens.length})
        </div>

        {loading ? (
          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', padding: '8px 0' }}>
            Cargando tokens...
          </div>
        ) : tokens.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', padding: '8px 0' }}>
            Todavía no tienes tokens MCP creados.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {tokens.map((tok) => (
              <div
                key={tok.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '10px 12px',
                  borderRadius: 12,
                  border: '1px solid var(--color-border-tertiary)',
                  background: 'var(--color-background-secondary)',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {tok.name}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                    <code>{tok.tokenPrefix}…</code> ·{' '}
                    {tok.profileId ? (profileNameMap.get(tok.profileId) || tok.profileId) : 'Todos los workspaces'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>
                    Último uso: {formatDateTime(tok.lastUsedAt)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={revokingId === tok.id}
                  onClick={() => handleRevoke(tok.id)}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--color-border-danger)',
                    background: 'var(--color-background-danger)',
                    color: 'var(--color-text-danger)',
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: revokingId === tok.id ? 'wait' : 'pointer',
                    flexShrink: 0,
                  }}
                >
                  {revokingId === tok.id ? '...' : 'Revocar'}
                </button>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={onClose}
          style={{
            marginTop: 14,
            width: '100%',
            padding: '8px 12px',
            borderRadius: 10,
            border: '1px solid var(--color-border-tertiary)',
            background: 'var(--color-background-secondary)',
            color: 'var(--color-text-secondary)',
            fontSize: 12,
            fontWeight: 500,
            cursor: 'pointer',
          }}
        >
          Volver
        </button>
      </div>
    </div>
  );
}

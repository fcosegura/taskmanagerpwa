import { importDataEncryptionKey } from '../../d1-field-crypto.js';
import { ensureSecuritySchema, ensureProfilesSchema } from '../schema.js';
import { authenticateMcpRequest } from './auth.js';
import { MCP_TOOLS, ToolError, executeMcpTool } from './tools.js';

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const SERVER_INFO = {
  name: 'taskmanagerpwa-mcp',
  version: '1.0.0',
};

const SERVER_INSTRUCTIONS = [
  'Servidor MCP remoto de Task Manager PWA.',
  'Usa list_profiles para descubrir workspaces y sus estados personalizados antes de mover o filtrar tareas si no conoces los estados.',
  'Todas las operaciones de escritura persisten directamente en la base de datos cifrada del usuario.',
].join(' ');

function mcpCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

function mcpJson(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...mcpCorsHeaders(),
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

async function handleJsonRpcMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return jsonRpcError(msg?.id ?? null, -32600, 'Invalid Request');
  }

  const isNotification = msg.id === undefined;
  const { id, method, params } = msg;

  if (method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION;
    return jsonRpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: SERVER_INFO,
      instructions: SERVER_INSTRUCTIONS,
    });
  }

  if (method === 'ping') {
    return jsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    if (!toolName) {
      return jsonRpcError(id, -32602, 'Invalid params: "name" is required');
    }
    const exists = MCP_TOOLS.some((t) => t.name === toolName);
    if (!exists) {
      return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
    }
    try {
      const result = await executeMcpTool(toolName, params?.arguments || {}, ctx);
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      });
    } catch (err) {
      if (err instanceof ToolError) {
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: err.message }],
          isError: true,
        });
      }
      console.error('[mcp] tool execution error', toolName, err);
      return jsonRpcError(id, -32603, 'Internal tool error');
    }
  }

  if (isNotification) return null;
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export async function handleMcpRequest(request, env, ctx) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: mcpCorsHeaders() });
  }

  if (request.method === 'GET') {
    return new Response(null, {
      status: 405,
      headers: {
        ...mcpCorsHeaders(),
        Allow: 'POST, DELETE, OPTIONS',
      },
    });
  }

  if (request.method === 'DELETE') {
    return new Response(null, { status: 204, headers: mcpCorsHeaders() });
  }

  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: {
        ...mcpCorsHeaders(),
        Allow: 'POST, DELETE, OPTIONS',
      },
    });
  }

  if (!env?.DB) {
    return mcpJson(jsonRpcError(null, -32603, 'D1 binding missing'), 500);
  }

  await ensureSecuritySchema(env);

  const auth = await authenticateMcpRequest(request, env, ctx);
  if (!auth) {
    return mcpJson(
      jsonRpcError(null, -32001, 'Unauthorized: valid Bearer token required'),
      401,
      { 'WWW-Authenticate': `Bearer realm="taskmanagerpwa-mcp", resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp"` }
    );
  }

  const dataKey = await importDataEncryptionKey(env.DATA_ENCRYPTION_KEY);
  if (!dataKey) {
    return mcpJson(jsonRpcError(null, -32603, 'Data encryption misconfigured'), 500);
  }

  const taskSchema = await ensureProfilesSchema(env);

  let body;
  try {
    body = await request.json();
  } catch {
    return mcpJson(jsonRpcError(null, -32700, 'Parse error: invalid JSON'), 400);
  }

  const toolCtx = {
    env,
    ctx,
    userId: auth.userId,
    scopedProfileId: auth.scopedProfileId,
    dataKey,
    taskSchema,
  };

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return mcpJson(jsonRpcError(null, -32600, 'Invalid Request: empty batch'), 400);
    }
    const responses = [];
    for (const item of body) {
      const res = await handleJsonRpcMessage(item, toolCtx);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: mcpCorsHeaders() });
    }
    return mcpJson(responses, 200);
  }

  const response = await handleJsonRpcMessage(body, toolCtx);
  if (response === null) {
    return new Response(null, { status: 202, headers: mcpCorsHeaders() });
  }
  return mcpJson(response, 200);
}

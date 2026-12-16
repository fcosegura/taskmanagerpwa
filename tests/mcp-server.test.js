import { Buffer } from 'node:buffer';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

function createTestEnv(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => sql.close());

  const prepare = (query) => {
    const statement = sql.prepare(query);
    let args = [];
    const bound = {
      bind(...values) { args = values; return bound; },
      async run() { return statement.run(...args); },
      async first() { return statement.get(...args) || null; },
      async all() { return { results: statement.all(...args) }; },
    };
    return bound;
  };

  const sessionA = 'a'.repeat(64);
  const sessionB = 'b'.repeat(64);
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  sql.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionA, 'user-a', expiresAt);
  sql.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionB, 'user-b', expiresAt);

  const env = {
    DB: {
      prepare,
      async batch(statements) {
        sql.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          sql.exec('COMMIT');
          return results;
        } catch (error) {
          sql.exec('ROLLBACK');
          throw error;
        }
      },
    },
    DATA_ENCRYPTION_KEY: '22'.repeat(32),
    ASSETS: { async fetch() { return new Response('asset fallback'); } },
  };

  async function apiCall(path, { method, body, session = sessionA } = {}) {
    const actualMethod = method || (body === undefined ? 'GET' : 'POST');
    return worker.fetch(new Request(`https://tasks.example.com/api${path}`, {
      method: actualMethod,
      headers: {
        Cookie: `__Host-taskmanager_session=${session}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, {});
  }

  async function mcpCall(payload, { token, method = 'POST' } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    return worker.fetch(new Request('https://tasks.example.com/mcp', {
      method,
      headers,
      ...(payload === undefined ? {} : { body: typeof payload === 'string' ? payload : JSON.stringify(payload) }),
    }), env, {});
  }

  async function callTool(token, name, args = {}, id = 1) {
    const resp = await mcpCall({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }, { token });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    return data;
  }

  return { sql, env, apiCall, mcpCall, callTool, sessionA, sessionB };
}

test('MCP token API creates hashed tokens, lists metadata without secrets, enforces tenant isolation and revokes', async (t) => {
  const { sql, apiCall, mcpCall, sessionB } = createTestEnv(t);

  const createResp = await apiCall('/mcp-tokens', { body: { name: 'Claude Desktop' } });
  assert.equal(createResp.status, 201);
  const created = await createResp.json();
  assert.match(created.token, /^tm_[0-9a-f]{64}$/);
  assert.equal(created.tokenInfo.name, 'Claude Desktop');
  assert.equal(created.tokenInfo.tokenPrefix, created.token.slice(0, 11));
  assert.equal(created.tokenInfo.profileId, null);

  // Raw token must never be stored in D1; name must be encrypted.
  const stored = sql.prepare('SELECT id, name, token_hash, token_prefix FROM mcp_tokens WHERE id = ?').get(created.tokenInfo.id);
  assert.notEqual(stored.token_hash, created.token);
  assert.match(stored.token_hash, /^[0-9a-f]{64}$/);
  assert.match(stored.name, /^v1\./);
  assert.notEqual(stored.name, 'Claude Desktop');

  // List tokens returns decrypted name and prefix, never raw token or hash.
  const listResp = await apiCall('/mcp-tokens');
  assert.equal(listResp.status, 200);
  const listed = await listResp.json();
  assert.equal(listed.tokens.length, 1);
  assert.equal(listed.tokens[0].name, 'Claude Desktop');
  assert.equal(listed.tokens[0].token_hash, undefined);

  // Another user cannot see or revoke user-a's token.
  const otherList = await (await apiCall('/mcp-tokens', { session: sessionB })).json();
  assert.deepEqual(otherList.tokens, []);
  const otherRevoke = await apiCall(`/mcp-tokens/${created.tokenInfo.id}`, { method: 'DELETE', session: sessionB });
  assert.equal(otherRevoke.status, 404);

  // Token works on /mcp before revocation.
  const pingOk = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: created.token });
  assert.equal(pingOk.status, 200);

  // Revoke and verify /mcp rejects it immediately.
  const revokeResp = await apiCall(`/mcp-tokens/${created.tokenInfo.id}`, { method: 'DELETE' });
  assert.equal(revokeResp.status, 200);
  const pingAfterRevoke = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'ping' }, { token: created.token });
  assert.equal(pingAfterRevoke.status, 401);
});

test('MCP Streamable HTTP handles CORS, auth errors, initialize, notifications, tools/list and batch requests', async (t) => {
  const { apiCall, mcpCall } = createTestEnv(t);
  const { token } = await (await apiCall('/mcp-tokens', { body: { name: 'Cursor' } })).json();

  // CORS preflight
  const optResp = await mcpCall(undefined, { method: 'OPTIONS' });
  assert.equal(optResp.status, 204);
  assert.equal(optResp.headers.get('Access-Control-Allow-Origin'), '*');

  // GET returns 405 for stateless Streamable HTTP
  const getResp = await mcpCall(undefined, { method: 'GET', token });
  assert.equal(getResp.status, 405);

  // Missing or invalid Bearer token returns 401
  const noAuth = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('WWW-Authenticate'), /Bearer/);

  const badAuth = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'invalid-token' });
  assert.equal(badAuth.status, 401);

  // initialize
  const initResp = await mcpCall({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } },
  }, { token });
  assert.equal(initResp.status, 200);
  const initBody = await initResp.json();
  assert.equal(initBody.result.protocolVersion, '2025-03-26');
  assert.equal(initBody.result.serverInfo.name, 'taskmanagerpwa-mcp');
  assert.ok(initBody.result.capabilities.tools);

  // notifications/initialized returns 202 with empty body
  const notifResp = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' }, { token });
  assert.equal(notifResp.status, 202);

  // tools/list returns all 9 task & profile tools
  const toolsResp = await (await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token })).json();
  const toolNames = toolsResp.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
    'list_profiles',
    'list_tasks',
    'get_task',
    'create_task',
    'update_task',
    'move_task_status',
    'close_task',
    'manage_subtasks',
    'delete_task',
  ]);

  // Unknown method returns JSON-RPC -32601
  const unknownResp = await (await mcpCall({ jsonrpc: '2.0', id: 3, method: 'unknown/method' }, { token })).json();
  assert.equal(unknownResp.error.code, -32601);

  // Batch request
  const batchResp = await (await mcpCall([
    { jsonrpc: '2.0', id: 10, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 11, method: 'tools/list' },
  ], { token })).json();
  assert.equal(batchResp.length, 2);
  assert.equal(batchResp[0].id, 10);
  assert.equal(batchResp[1].id, 11);
});

test('MCP task lifecycle: create, list/filter, get, update, move status, subtasks, close, delete, and PWA /api/data sync', async (t) => {
  const { sql, apiCall, callTool } = createTestEnv(t);
  const { token } = await (await apiCall('/mcp-tokens', { body: { name: 'Remote Agent' } })).json();

  // 1. list_profiles
  const profilesRes = await callTool(token, 'list_profiles');
  assert.equal(profilesRes.result.isError, false);
  const profilesData = profilesRes.result.structuredContent;
  assert.equal(profilesData.defaultProfileId, 'user-a:work');
  assert.equal(profilesData.profiles.length, 1);
  assert.ok(profilesData.profiles[0].statuses.some((s) => s.v === 'in_progress'));

  // 2. create_task
  const createRes = await callTool(token, 'create_task', {
    name: 'Implementar servidor MCP',
    priority: 'high',
    category: 'Backend',
    ticketNumber: 'MCP-42',
    date: '2026-12-20',
    notes: 'Soportar creación, edición y cierre remoto.',
    subtasks: ['Definir esquema', { text: 'Escribir tests', done: false }],
    statusComment: 'Creada desde agente remoto',
  });
  assert.equal(createRes.result.isError, false);
  const createdTask = createRes.result.structuredContent.task;
  assert.equal(createdTask.name, 'Implementar servidor MCP');
  assert.equal(createdTask.status, 'not_done');
  assert.equal(createdTask.priority, 'high');
  assert.equal(createdTask.subtasks.length, 2);
  assert.equal(createdTask.statusLog.length, 1);

  // Verify encrypted storage in D1
  const rawRow = sql.prepare('SELECT name, notes FROM tasks WHERE id = ?').get(`user-a:work::${createdTask.id}`);
  assert.match(rawRow.name, /^v1\./);
  assert.notEqual(rawRow.name, 'Implementar servidor MCP');

  // Verify immediately readable by the PWA /api/data endpoint
  const pwaData = await (await apiCall('/data')).json();
  assert.equal(pwaData.tasks.length, 1);
  assert.equal(pwaData.tasks[0].id, createdTask.id);
  assert.equal(pwaData.tasks[0].name, 'Implementar servidor MCP');

  // 3. get_task by ticketNumber
  const getByTicket = await callTool(token, 'get_task', { ticketNumber: 'mcp-42' });
  assert.equal(getByTicket.result.isError, false);
  assert.equal(getByTicket.result.structuredContent.task.id, createdTask.id);

  // 4. update_task (partial update preserves untouched fields)
  const updateRes = await callTool(token, 'update_task', {
    taskId: createdTask.id,
    priority: 'critical',
    notes: 'Notas actualizadas por el agente.',
  });
  assert.equal(updateRes.result.isError, false);
  assert.equal(updateRes.result.structuredContent.task.priority, 'critical');
  assert.equal(updateRes.result.structuredContent.task.name, 'Implementar servidor MCP');
  assert.equal(updateRes.result.structuredContent.task.category, 'Backend');

  // 5. move_task_status using human label ("En progreso") + comment
  const moveRes = await callTool(token, 'move_task_status', {
    taskId: createdTask.id,
    status: 'En progreso',
    comment: 'Arrancando desarrollo',
  });
  assert.equal(moveRes.result.isError, false);
  assert.equal(moveRes.result.structuredContent.previousStatus, 'not_done');
  assert.equal(moveRes.result.structuredContent.task.status, 'in_progress');
  assert.equal(moveRes.result.structuredContent.task.statusLog.length, 2);

  // Invalid status returns helpful isError response
  const badMove = await callTool(token, 'move_task_status', {
    taskId: createdTask.id,
    status: 'estado_inexistente',
  });
  assert.equal(badMove.result.isError, true);
  assert.match(badMove.result.content[0].text, /Estado inválido/);

  // 6. manage_subtasks: add, complete, remove
  const addSt = await callTool(token, 'manage_subtasks', {
    taskId: createdTask.id,
    action: 'add',
    text: 'Documentar conexión',
  });
  assert.equal(addSt.result.structuredContent.task.subtasks.length, 3);
  const firstStId = addSt.result.structuredContent.task.subtasks[0].id;

  const completeSt = await callTool(token, 'manage_subtasks', {
    taskId: createdTask.id,
    action: 'complete',
    subtaskId: firstStId,
  });
  assert.equal(completeSt.result.structuredContent.task.subtasks[0].done, true);

  // 7. list_tasks with filters
  const filtered = await callTool(token, 'list_tasks', {
    status: 'in_progress',
    priority: 'critical',
    search: 'MCP-42',
    includeCompleted: false,
  });
  assert.equal(filtered.result.structuredContent.total, 1);

  // 8. close_task with completeSubtasks and comment
  const closeRes = await callTool(token, 'close_task', {
    taskId: createdTask.id,
    comment: 'Desplegado y verificado',
    completeSubtasks: true,
  });
  assert.equal(closeRes.result.isError, false);
  const closedTask = closeRes.result.structuredContent.task;
  assert.equal(closedTask.status, 'done');
  assert.ok(closedTask.completedAt);
  assert.ok(closedTask.subtasks.every((st) => st.done));
  assert.equal(closedTask.statusLog.length, 3);

  // Reopening clears completedAt
  const reopenRes = await callTool(token, 'move_task_status', {
    taskId: createdTask.id,
    status: 'in_progress',
  });
  assert.equal(reopenRes.result.structuredContent.task.completedAt, '');

  // 9. delete_task
  const deleteRes = await callTool(token, 'delete_task', { taskId: createdTask.id });
  assert.equal(deleteRes.result.isError, false);
  assert.equal(deleteRes.result.structuredContent.deleted, true);

  const afterDelete = await callTool(token, 'list_tasks');
  assert.equal(afterDelete.result.structuredContent.total, 0);
});

test('MCP respects profile-scoped tokens and custom profile statuses', async (t) => {
  const { apiCall, callTool } = createTestEnv(t);

  // Create second profile with custom terminal status
  const profRes = await (await apiCall('/profiles', { body: { name: 'Personal' } })).json();
  const personalId = profRes.profile.id;
  const customStatuses = [
    { v: 'todo', label: 'Por hacer', kind: 'backlog', isTerminal: false, canBeFocused: true },
    { v: 'doing', label: 'Haciendo', kind: 'active', isTerminal: false, canBeFocused: true },
    { v: 'archived', label: 'Archivado', kind: 'done', isTerminal: true, canBeFocused: false },
  ];
  assert.equal((await apiCall('/profiles/update', { body: { profileId: personalId, customStatuses } })).status, 200);

  // Create a token scoped ONLY to Personal
  const { token } = await (await apiCall('/mcp-tokens', {
    body: { name: 'Personal Agent', profileId: personalId },
  })).json();

  // list_profiles only exposes Personal
  const profilesRes = await callTool(token, 'list_profiles');
  assert.equal(profilesRes.result.structuredContent.scopedToSingleProfile, true);
  assert.deepEqual(profilesRes.result.structuredContent.profiles.map((p) => p.id), [personalId]);

  // Attempting to access user-a:work is rejected
  const crossProfile = await callTool(token, 'list_tasks', { profileId: 'user-a:work' });
  assert.equal(crossProfile.result.isError, true);
  assert.match(crossProfile.result.content[0].text, /solo tiene acceso/);

  // Creating & closing a task in Personal uses custom statuses
  const created = await callTool(token, 'create_task', { name: 'Comprar café' });
  assert.equal(created.result.structuredContent.task.status, 'todo');

  const closed = await callTool(token, 'close_task', { taskId: created.result.structuredContent.task.id });
  assert.equal(closed.result.structuredContent.task.status, 'archived');
  assert.ok(closed.result.structuredContent.task.completedAt);
});

test('ChatGPT OAuth discovery, consent, S256, rotation and revocation', async t => {
  const { env, sessionA, mcpCall, apiCall } = createTestEnv(t);
  const origin = 'https://tasks.example.com';
  const fetchWorker = (path, init) => worker.fetch(new Request(origin + path, init), env, {});
  const post = (path, data, headers) => fetchWorker(path, { method: 'POST', headers, body: new URLSearchParams(data) });
  const challenge = (await mcpCall({})).headers.get('www-authenticate');
  assert.ok(challenge.includes(origin + '/.well-known/oauth-protected-resource/mcp'));
  const resource = await (await fetchWorker('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, origin + '/mcp');
  assert.deepEqual(resource.authorization_servers, [origin]);
  const server = await (await fetchWorker('/.well-known/oauth-authorization-server')).json();
  assert.equal(server.issuer, origin);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  const register = uri => fetchWorker('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [uri] }) });
  assert.equal((await register('https://example.org')).status, 400);
  const legacy = 'https://chatgpt.com/connector_platform_oauth_redirect';
  assert.equal((await (await register(legacy)).json()).client_id, 'chatgpt-1');
  const redirect_uri = 'https://chatgpt.com/connector/oauth/Example_9-ABC';
  for (const invalid of [redirect_uri + '?next=x', redirect_uri + '#fragment',
    redirect_uri.replace('.com/', '.com.example.org/'), redirect_uri + '/../other']) {
    assert.equal((await register(invalid)).status, 400);
  }
  const { client_id } = await (await register(redirect_uri)).json();
  const code_verifier = 'v'.repeat(48);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code_verifier));
  const code_challenge = Buffer.from(digest).toString('base64url');
  const path = '/authorize?' + new URLSearchParams({ client_id, redirect_uri, code_challenge,
    code_challenge_method: 'S256', response_type: 'code', state: 'xyz', resource: resource.resource });
  assert.ok(client_id);
  const other = await (await register(redirect_uri + '2')).json();
  assert.notEqual(other.client_id, client_id);
  assert.equal((await fetchWorker(path.replace(client_id, other.client_id))).status, 400);
  assert.equal((await fetchWorker(path.replace(client_id, 'chatgpt-3'))).status, 400);
  const headers = { Cookie: '__Host-taskmanager_session=' + sessionA, Origin: origin };
  assert.match(await (await fetchWorker(path)).text(), /Continuar/);
  const html = await (await fetchWorker(path, { headers })).text();
  const proof = html.match(/name="proof" value="([^"]+)"/)[1];
  assert.equal((await post(path, { choice: 'allow' }, headers)).status, 400);
  const deny = await post(path, { choice: 'deny', proof }, headers);
  assert.match(deny.headers.get('location'), /access_denied/);
  const allow = await post(path, { choice: 'allow', proof }, headers);
  const params = new URL(allow.headers.get('location')).searchParams;
  assert.equal(params.get('state'), 'xyz');
  const data = { grant_type: 'authorization_code', client_id, code: params.get('code'), redirect_uri, code_verifier };
  assert.equal((await post('/token', { ...data, code_verifier: 'x'.repeat(48) })).status, 400);
  assert.equal((await post('/token', { ...data, resource: origin })).status, 400);
  const tokens = await (await post('/token', data)).json();
  assert.equal((await post('/token', data)).status, 400);
  const ping = token => mcpCall({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token });
  assert.equal((await ping(tokens.access_token)).status, 200);
  const refresh = { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token };
  const next = await (await post('/token', refresh)).json();
  assert.equal((await post('/token', refresh)).status, 400);
  assert.equal((await ping(tokens.access_token)).status, 401);
  assert.equal((await ping(next.access_token)).status, 200);
  assert.equal((await (await apiCall('/mcp-tokens')).json()).tokens[0].name, 'ChatGPT (OAuth)');
  await post('/revoke', { client_id, token: next.refresh_token });
  assert.equal((await ping(next.access_token)).status, 401);
  assert.equal((await post('/token', { ...refresh, refresh_token: next.refresh_token })).status, 400);
});

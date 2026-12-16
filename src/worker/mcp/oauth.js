import { encryptField, importDataEncryptionKey, sha256HexOfUtf8 as hash } from '../../d1-field-crypto.js';
import { authenticate, getSessionTokenFromRequest } from '../auth.js';
import { json, SECURITY_HEADERS } from '../http.js';
import { ensureSecuritySchema } from '../schema.js';

// Public clients have no secret. Each allowed callback set has a stable client ID.
const callbacks = [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://platform.openai.com/apps-manage/oauth',
];
const grants = ['authorization_code', 'refresh_token'];
const accessLifetime = 3600;
const now = () => Math.floor(Date.now() / 1000);
const random = () => (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
const error = (error = 'invalid_request') => json({ error }, { status: 400 });
const headers = { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' };

function metadata(origin, path) {
  if (['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)) {
    return { resource: origin + '/mcp', authorization_servers: [origin],
      scopes_supported: ['mcp'], bearer_methods_supported: ['header'] };
  }
  if (path === '/.well-known/oauth-authorization-server') {
    return {
      issuer: origin, authorization_endpoint: origin + '/authorize',
      registration_endpoint: origin + '/register', token_endpoint: origin + '/token',
      revocation_endpoint: origin + '/revoke', scopes_supported: ['mcp'],
      response_types_supported: ['code'], grant_types_supported: grants,
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
    };
  }
}

// Keep legacy IDs stable. Bind a connector-specific callback to its exact URI
// without storing untrusted registration requests in D1.
function connectorCallback(uri) {
  return typeof uri === 'string' &&
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,256}(?:\/(?:callback|redirect))?$/.test(uri);
}

async function matchesCallback(client, redirect) {
  const match = /^chatgpt-([0-3])(?:-([a-f0-9]{64}))?$/.exec(client);
  if (!match) return false;
  const index = callbacks.indexOf(redirect);
  if (index >= 0) return Boolean(Number(match[1]) & (1 << index));
  return connectorCallback(redirect) && match[2] === await hash(redirect);
}

async function register(request) {
  const body = await request.json().catch(() => null);
  const uris = body?.redirect_uris;
  const custom = Array.isArray(uris) ? uris.filter(uri => !callbacks.includes(uri)) : [];
  if (!Array.isArray(uris) || !uris.length || custom.length > 1 || !custom.every(connectorCallback)) {
    return error('invalid_redirect_uri');
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
    return error('invalid_client_metadata');
  }
  const mask = callbacks.reduce((n, uri, i) => n | (uris.includes(uri) ? 1 << i : 0), 0);
  const suffix = custom.length ? '-' + await hash(custom[0]) : '';
  return json({ client_id: 'chatgpt-' + mask + suffix, redirect_uris: uris, token_endpoint_auth_method: 'none',
    grant_types: grants, response_types: ['code'], scope: 'mcp' }, { status: 201 });
}

function page(content, redirect) {
  // Some browsers apply form-action to the 303 destination too.
  const policy = SECURITY_HEADERS['Content-Security-Policy'];
  const csp = redirect ? policy.replace("form-action 'self'", "form-action 'self' " + redirect) : policy;
  return new Response(`<!doctype html><html lang="es"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Task Manager · ChatGPT</title>
    <style>body{font:18px/1.5 system-ui;color:#17233c;max-width:30rem;margin:10vh auto;padding:1.5rem}
    button{font:inherit;background:#2050b5;color:white;border:0;border-radius:.6rem;padding:.6rem 1rem;cursor:pointer}
    button:first-child{background:#edf1fa;color:#17233c}</style>
    <main>Task Manager · MCP<h1>Conectar con ChatGPT</h1>${content}</main></html>`,
  { headers: { ...headers, 'Content-Security-Policy': csp, 'Content-Type': 'text/html; charset=utf-8' } });
}

async function authorize(request, url, env) {
  const p = url.searchParams;
  const client = p.get('client_id');
  const redirect = p.get('redirect_uri');
  const challenge = p.get('code_challenge');
  if (!(await matchesCallback(client, redirect)) ||
      p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(challenge || '')) return error();

  const user = await authenticate(request, env);
  if (!user) {
    return page(`<p>Abre Task Manager e inicia sesión con Google si hace falta. Después vuelve aquí y pulsa Continuar.</p>
      <p><a href="/" target="_blank" rel="noopener">Abrir Task Manager</a></p><a href="">Continuar</a>`);
  }

  // Bind the form to both the PWA session and the complete authorization request.
  const proof = await hash(JSON.stringify([getSessionTokenFromRequest(request), url.href]));
  if (request.method === 'GET') {
    return page(`<p>ChatGPT podrá consultar, crear, modificar y eliminar tareas en <strong>todos tus perfiles</strong>.
      Puedes retirar el acceso en Configuración → Acceso remoto (MCP).</p>
      <form method="post"><input type="hidden" name="proof" value="${proof}">
      <button name="choice" value="deny">Cancelar</button> <button name="choice" value="allow">Autorizar</button></form>`, redirect);
  }

  const form = await request.formData().catch(() => null);
  if (request.headers.get('Origin') !== url.origin || form?.get('proof') !== proof) return error();
  const target = new URL(redirect);
  if (p.has('state')) target.searchParams.set('state', p.get('state'));
  if (form.get('choice') !== 'allow') {
    target.searchParams.set('error', 'access_denied');
  } else {
    const db = env.DB;
    await db.prepare(`DELETE FROM mcp_tokens WHERE user_id = ? AND id IN
      (SELECT id FROM mcp_oauth WHERE refresh_expires <= ?)`).bind(user, now()).run();
    const count = await db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL').bind(user).first();
    if (count.n >= 20) return page('<p>Has alcanzado el límite de 20 conexiones. Revoca una en Acceso remoto (MCP).</p>');
    const id = crypto.randomUUID();
    const code = random();
    const key = await importDataEncryptionKey(env.DATA_ENCRYPTION_KEY);
    const name = await encryptField(key, 'ChatGPT (OAuth)');
    await db.batch([
      db.prepare('INSERT INTO mcp_tokens (id,user_id,name,token_hash,token_prefix) VALUES (?,?,?,?,?)')
        .bind(id, user, name, 'oauth:' + id, 'OAuth'),
      db.prepare(`INSERT INTO mcp_oauth (id,issuer,client_id,redirect_uri,challenge,code_hash,expires,refresh_expires)
        VALUES (?,?,?,?,?,?,?,?)`).bind(id, url.origin, client, redirect, challenge, await hash(code), now()+300, now()+300),
    ]);
    target.searchParams.set('code', code);
  }
  return new Response(null, { status: 303, headers: { ...headers, Location: target.href } });
}

async function exchange(p, origin, db) {
  const grant = p.get('grant_type');
  if (!grants.includes(grant)) return error('unsupported_grant_type');
  const client = p.get('client_id');
  const access = 'oa_' + random();
  const refresh = 'or_' + random();
  const time = now();
  const values = [await hash(access), await hash(refresh), time + accessLifetime, time + 30*86400, origin, client];
  // Each conditional update consumes its credential once, even on concurrent exchanges.
  const update = `UPDATE mcp_oauth SET code_hash=NULL, access_hash=?, refresh_hash=?, expires=?, refresh_expires=?
    WHERE issuer=? AND client_id=? AND id IN (SELECT id FROM mcp_tokens WHERE revoked_at IS NULL)`;
  let row;
  if (grant === 'authorization_code') {
    const verifier = p.get('code_verifier');
    if (!/^[\w.~-]{43,128}$/.test(verifier || '') || !p.get('code')) return error('invalid_grant');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    row = await db.prepare(update + ' AND code_hash=? AND redirect_uri=? AND challenge=? AND expires>? RETURNING id')
      .bind(...values, await hash(p.get('code')), p.get('redirect_uri'), challenge, time).first();
  } else {
    if (!p.get('refresh_token')) return error('invalid_grant');
    row = await db.prepare(update + ' AND refresh_hash=? AND refresh_expires>? RETURNING id')
      .bind(...values, await hash(p.get('refresh_token')), time).first();
  }
  if (!row) return error('invalid_grant');
  return json({ access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: accessLifetime, scope: 'mcp' });
}

export async function handleOAuth(request, url, env) {
  const { pathname, origin } = url;
  const doc = metadata(origin, pathname);
  if (doc) return json(doc, { headers: { 'Access-Control-Allow-Origin': '*' } });
  if (!['/authorize','/register','/token','/revoke'].includes(pathname)) return null;
  if (request.method !== 'POST' && !(pathname === '/authorize' && request.method === 'GET')) {
    return new Response(null, { status: 405, headers });
  }
  if (pathname === '/register') return register(request);
  await ensureSecuritySchema(env);
  const p = pathname === '/authorize' ? url.searchParams : new URLSearchParams(await request.text());
  if (new Set(p.keys()).size !== [...p.keys()].length) return error();
  if (p.has('resource') && p.get('resource') !== origin + '/mcp') return error('invalid_target');
  if (p.get('scope') && p.get('scope') !== 'mcp') return error('invalid_scope');
  if (pathname === '/authorize') return authorize(request, url, env);
  if (pathname === '/token') return exchange(p, origin, env.DB);
  if (!p.get('token')) return error();
  const digest = await hash(p.get('token'));
  await env.DB.prepare(`DELETE FROM mcp_tokens WHERE id IN (SELECT id FROM mcp_oauth
    WHERE issuer=? AND client_id=? AND (access_hash=? OR refresh_hash=?))`)
    .bind(origin, p.get('client_id'), digest, digest).run();
  return new Response(null, { headers });
}

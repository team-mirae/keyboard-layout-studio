// OAuth 2.1 for the public MCP endpoint (claude.ai custom connectors), adapted from
// companion-shell's oauth.js (which was ported from magic-dart-client).
//
// - The consent page is on the private app host (APP_ORIGIN): only the owner's devices
//   can open it, so every new connection needs an Accept from one of them.
// - The issuer (the public relay route) serves /mcp and the machine-facing endpoints
//   (metadata, registration, token, revocation).
// - The owner chooses on the consent page whether a client may only read layouts or also change them.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const READ = 'layouts:read';
export const WRITE = 'layouts:write';
export const SCOPES = [READ, WRITE];
const CODE_TTL = 10 * 60 * 1000;
const ACCESS_TTL = 60 * 60 * 1000;
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000;
const REGISTRATIONS_PER_HOUR = 30;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const token = (bytes = 32) => randomBytes(bytes).toString('base64url');

const DATA_DIR = process.env.DATA_DIR || '/data';
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const DB_PATH = path.join(DATA_DIR, 'oauth.db');
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
    created_at INTEGER NOT NULL, approved_at INTEGER, revoked_at INTEGER, issuer TEXT, scope TEXT);
  CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, scope TEXT NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
`);
fs.chmodSync(DB_PATH, 0o600);

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export class OAuthError extends Error {
  constructor(error, description, status = 400) {
    super(description);
    this.error = error;
    this.description = description;
    this.status = status;
  }
  send(res) {
    res.status(this.status).set('cache-control', 'no-store').json({ error: this.error, error_description: this.description });
  }
}

export function metadata(issuer, appOrigin, resourceName) {
  return {
    authorizationServer: {
      issuer,
      authorization_endpoint: `${appOrigin}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPES,
    },
    protectedResource: {
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      scopes_supported: SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: resourceName,
    },
  };
}

function isLoopback(u) {
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}
function validRedirect(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    return u.protocol === 'https:' || isLoopback(u) || /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(u.protocol);
  } catch {
    return false;
  }
}
/** Exact match, except loopback redirects may use any port (RFC 8252 §7.3). */
export function redirectMatches(registered, candidate) {
  if (registered.includes(candidate)) return true;
  let c;
  try { c = new URL(candidate); } catch { return false; }
  if (!isLoopback(c)) return false;
  return registered.some((r) => {
    const u = new URL(r);
    return isLoopback(u) && u.hostname === c.hostname && u.pathname === c.pathname && u.search === c.search;
  });
}

// ── Dynamic client registration (RFC 7591) ──
export function register(body = {}, issuer = null) {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM oauth_clients WHERE created_at > ?').get(Date.now() - 3600_000);
  if (n >= REGISTRATIONS_PER_HOUR) throw new OAuthError('temporarily_unavailable', 'too many registrations, try again later', 429);
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirect)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https, loopback http, or a private-use scheme');
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
    throw new OAuthError('invalid_client_metadata', 'only public clients (token_endpoint_auth_method=none) are supported');
  }
  const name = typeof body.client_name === 'string' && body.client_name.trim()
    ? body.client_name.trim().slice(0, 100) : 'Unnamed MCP client';
  const client_id = `mcp_${token(16)}`;
  const now = Date.now();
  db.prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, issuer) VALUES (?, ?, ?, ?, ?)')
    .run(client_id, name, JSON.stringify(uris), now, issuer);
  return {
    client_id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPES.join(' '),
  };
}

export function getClient(client_id) {
  const r = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(client_id);
  return r && { ...r, redirect_uris: JSON.parse(r.redirect_uris) };
}

// ── Authorization request (consent page on the mesh host) ──
export function parseAuthRequest(params) {
  const client = getClient(params.get('client_id') ?? '');
  if (!client || client.revoked_at) return { ok: false, fatal: 'Unknown or revoked client.' };
  const redirect_uri = params.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
  if (!redirect_uri || !redirectMatches(client.redirect_uris, redirect_uri)) {
    return { ok: false, fatal: 'redirect_uri does not match the registered one.' };
  }
  const state = params.get('state');
  const fail = (error, description) => ({ ok: false, redirect: errorRedirect(redirect_uri, state, error, description) });
  if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code');
  const code_challenge = params.get('code_challenge');
  if (!code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(code_challenge)) return fail('invalid_request', 'PKCE code_challenge required');
  if ((params.get('code_challenge_method') ?? 'plain') !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256');
  const requested = (params.get('scope') ?? SCOPES.join(' ')).split(' ').filter(Boolean);
  if (requested.some((s) => !SCOPES.includes(s))) return fail('invalid_scope', `supported scopes: ${SCOPES.join(' ')}`);
  return { ok: true, req: { client, redirect_uri, state, code_challenge, requested, resource: params.get('resource') } };
}

function errorRedirect(redirect_uri, state, error, description) {
  const u = new URL(redirect_uri);
  u.searchParams.set('error', error);
  u.searchParams.set('error_description', description);
  if (state) u.searchParams.set('state', state);
  return u.toString();
}

/** The owner's grant: `write` true gives read and write, false read only. */
export function approve(req, issuer, write) {
  const scope = write ? `${READ} ${WRITE}` : READ;
  const code = token();
  tx(() => {
    db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(sha256(code), req.client.client_id, req.redirect_uri, req.code_challenge, scope, req.resource, Date.now() + CODE_TTL);
    db.prepare('UPDATE oauth_clients SET approved_at = ?, scope = ? WHERE client_id = ?').run(Date.now(), scope, req.client.client_id);
  });
  const u = new URL(req.redirect_uri);
  u.searchParams.set('code', code);
  if (req.state) u.searchParams.set('state', req.state);
  u.searchParams.set('iss', issuer);
  return u.toString();
}

export function deny(req) {
  return errorRedirect(req.redirect_uri, req.state, 'access_denied', 'the owner declined the connection');
}

// ── Token endpoint ──
function issueTokens(client_id, scope) {
  const access = token();
  const refresh = token();
  const now = Date.now();
  const put = db.prepare('INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  put.run(sha256(access), 'access', client_id, scope, now + ACCESS_TTL, now);
  put.run(sha256(refresh), 'refresh', client_id, scope, now + REFRESH_TTL, now);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope };
}

function pkceOk(verifier, challenge) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function exchange(form) {
  const grant = form.grant_type;
  const client_id = form.client_id ?? '';
  const client = getClient(client_id);
  if (!client || client.revoked_at) throw new OAuthError('invalid_client', 'unknown or revoked client', 401);

  if (grant === 'authorization_code') {
    const hash = sha256(form.code ?? '');
    // Single use: take the code out (committed) before validating anything.
    const row = tx(() => {
      const r = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash);
      db.prepare('DELETE FROM oauth_codes WHERE code_hash = ? OR expires_at < ?').run(hash, Date.now());
      return r;
    });
    if (!row || row.expires_at < Date.now() || row.client_id !== client_id) throw new OAuthError('invalid_grant', 'invalid or expired code');
    if ((form.redirect_uri ?? row.redirect_uri) !== row.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
    if (!pkceOk(form.code_verifier ?? '', row.code_challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
    return issueTokens(client_id, row.scope);
  }

  if (grant === 'refresh_token') {
    const hash = sha256(form.refresh_token ?? '');
    return tx(() => {
      const row = db.prepare(`SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`).get(hash);
      if (!row || row.client_id !== client_id || row.expires_at < Date.now()) throw new OAuthError('invalid_grant', 'invalid refresh token');
      db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(hash); // rotation
      return issueTokens(client_id, row.scope);
    });
  }

  throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
}

export function revokeToken(raw) {
  db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(sha256(raw ?? ''));
}

/** Resolves an Authorization header to its client and scopes, or null. */
export function verifyAccess(header) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/i.exec(header ?? '');
  if (!m) return null;
  const hash = sha256(m[1]);
  const row = db.prepare(
    `SELECT t.client_id, t.scope, t.expires_at, c.client_name FROM oauth_tokens t
     JOIN oauth_clients c ON c.client_id = t.client_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND c.revoked_at IS NULL`,
  ).get(hash);
  if (!row || row.expires_at < Date.now()) return null;
  db.prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE token_hash = ?').run(Date.now(), hash);
  return { client_id: row.client_id, client_name: row.client_name, scopes: row.scope.split(' ') };
}

// ── Management (Connections page on the mesh UI) ──
export function listClients() {
  return db.prepare(
    `SELECT c.client_id, c.client_name, c.redirect_uris, c.created_at, c.approved_at, c.revoked_at, c.scope,
            MAX(t.last_used_at) AS last_used_at,
            SUM(t.kind = 'refresh' AND t.expires_at > @now) AS active_grants
     FROM oauth_clients c LEFT JOIN oauth_tokens t ON t.client_id = c.client_id
     WHERE c.approved_at IS NOT NULL OR c.created_at > @recent
     GROUP BY c.client_id ORDER BY c.revoked_at IS NOT NULL, COALESCE(MAX(t.last_used_at), c.created_at) DESC`,
  ).all({ now: Date.now(), recent: Date.now() - 86400_000 })
    .map((r) => ({ ...r, redirect_uris: JSON.parse(r.redirect_uris), active_grants: r.active_grants || 0 }));
}

export function revokeClient(client_id) {
  tx(() => {
    db.prepare('UPDATE oauth_clients SET revoked_at = ? WHERE client_id = ?').run(Date.now(), client_id);
    db.prepare('DELETE FROM oauth_tokens WHERE client_id = ?').run(client_id);
    db.prepare('DELETE FROM oauth_codes WHERE client_id = ?').run(client_id);
  });
}

export function purgeExpired() {
  const now = Date.now();
  db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM oauth_clients WHERE approved_at IS NULL AND created_at < ?').run(now - 7 * 86400_000);
}

// keyboard-studio: Keyboard Layout Studio with a server-side layout store and an MCP endpoint.
//
// Two listeners, each published only on the host's loopback and fronted by a reverse proxy:
// - APP (PORT_APP): the studio web app, its layout sync API, the OAuth consent page and the
//   Connections page, at https://APP_HOST on a private network. The reverse proxy sets X-CS-Peer to the caller's
//   address; only addresses matching OWNER_PEER_RE get in.
// - PUBLIC (PORT_PUBLIC): /mcp and the machine-facing OAuth endpoints, reached from the internet
//   through a public relay (the reverse proxy accepts that listener's connections from the relay only).
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as oauth from './oauth.js';
import * as store from './store.js';
import * as studio from './studio.js';
import { renderSvg, rasterize } from './render.js';

const APP_HOST = (process.env.APP_HOST || 'localhost').toLowerCase();
const APP_ORIGIN = `https://${APP_HOST}`;
const PUBLIC_HOSTS = (process.env.PUBLIC_HOSTS || 'localhost').toLowerCase()
  .split(',').map((s) => s.trim()).filter(Boolean);
const PORT_APP = Number(process.env.PORT_APP || 8850);
const PORT_PUBLIC = Number(process.env.PORT_PUBLIC || 8851);
const OWNER_PEER_RE = new RegExp(process.env.OWNER_PEER_RE || '^127\\.0\\.0\\.1$'); // set to your private network's owner range
const WEB_DIR = process.env.WEB_DIR || '/app/web';
const RESOURCE_NAME = 'Keyboard Layout Studio';
const VERSION = process.env.KS_VERSION || 'dev';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fail = (res, e) => {
  if (e instanceof store.StoreError) return res.status(e.status).json({ error: e.message });
  throw e;
};

// ───────────────────────── layouts ─────────────────────────

function summary(entry) {
  let l = {};
  try { l = JSON.parse(entry.text); } catch {}
  const rows = new Set((l.keys || []).map((k) => k?.matrix?.row).filter((r) => r !== undefined));
  const cols = new Set((l.keys || []).map((k) => k?.matrix?.col).filter((c) => c !== undefined));
  return {
    name: entry.name,
    keys: Array.isArray(l.keys) ? l.keys.length : 0,
    layers: l.layerCount ?? 1,
    matrix: rows.size || cols.size ? `${rows.size} rows x ${cols.size} cols in use` : 'unassigned',
    description: l.metadata?.description || undefined,
    author: l.metadata?.author || undefined,
    modified: l.metadata?.modified || new Date(entry.mtime).toISOString(),
  };
}

/** Sanitizes with the studio's own loadLayout(), stamps modified, saves under the layout's name. */
function saveLayout(input, { overwrite, expectedName } = {}) {
  const { layout, corrected } = studio.normalize(input);
  if (!layout.name || !layout.name.trim()) throw new store.StoreError(400, 'layout.name is required');
  layout.name = layout.name.trim();
  if (expectedName !== undefined && layout.name !== expectedName) {
    throw new store.StoreError(400, `layout.name became "${layout.name}" after sanitizing (50 characters at most)`);
  }
  const now = new Date().toISOString();
  layout.metadata = { ...(layout.metadata || {}), created: layout.metadata?.created || now, modified: now };
  if (store.exists(layout.name) && !overwrite) {
    throw new store.StoreError(409, `a layout named "${layout.name}" exists; pass overwrite: true to replace it (the old version is kept)`);
  }
  const replaced = store.write(layout.name, JSON.stringify(layout, null, 2));
  return { layout, corrected, replaced };
}

function readLayout(name) {
  return JSON.parse(store.read(store.checkName(name)));
}

// ───────────────────────── MCP ─────────────────────────

const INSTRUCTIONS = `Keyboard Layout Studio layouts saved on the owner's server (the same store the studio web app saves to).
Units are "u" (1u = one standard keycap). A layout is {name (<=50 chars), keys[], layerCount (1-16), legendFont?, rotationCenter?, layoutOptions?, metadata?{author, description, created, modified}}.
A key is {id (unique string), x, y (top-left, 0-50 / 0-20u), width, height (0.25-15 / 0.25-5u), legend{topLeft..bottomRight, 9 positions, <=10 chars each}, matrix{row?, col? (0-32)}, keycodes?{"<layer>": "<QMK keycode>"}, rotation? (degrees, around the key centre), shape? ("rectangle" | "iso-enter" | "big-ass-enter" | "circle"; special shapes have fixed sizes), layoutOption?{group, choice} (Vial layout options, 0-based)}.
Writes go through the studio's own validation: out-of-range values are clamped and reported. Every overwrite keeps the previous version and deletes go to trash, so list_versions/get_version can recover them.
Use search_keycodes to find QMK keycodes. Exports produce QMK keyboard.json, Vial vial.json or a QMK keymap.c.`;

const ro = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const json = (v) => text(JSON.stringify(v, null, 2));
const errText = (e) => ({ isError: true, content: [{ type: 'text', text: e instanceof store.StoreError || e instanceof Error ? e.message : String(e) }] });
const wrap = (fn) => async (args) => { try { return await fn(args); } catch (e) { return errText(e); } };

const KeySchema = z.looseObject({
  id: z.string().optional(),
  x: z.number(), y: z.number(), width: z.number(), height: z.number(),
  legend: z.record(z.string(), z.string()).optional(),
  matrix: z.object({ row: z.number().int().optional(), col: z.number().int().optional() }).optional(),
  keycodes: z.record(z.string(), z.string()).optional(),
  rotation: z.number().optional(),
  shape: z.enum(['rectangle', 'iso-enter', 'big-ass-enter', 'circle']).optional(),
  layoutOption: z.object({ group: z.number().int(), choice: z.number().int() }).optional(),
});
const LayoutSchema = z.looseObject({
  name: z.string().min(1).max(50),
  keys: z.array(KeySchema),
  layerCount: z.number().int().min(1).max(16).optional(),
});
const withDefaults = (k, i) => ({ legend: {}, matrix: {}, keycodes: {}, ...k, id: k.id ?? String(i + 1) });

function buildMcp(scopes) {
  const server = new McpServer({ name: 'keyboard-studio', version: VERSION }, { instructions: INSTRUCTIONS });
  const canWrite = scopes.includes(oauth.WRITE);

  server.registerTool('list_layouts', {
    title: 'List layouts', description: 'Lists the saved keyboard layouts with key counts, layers, matrix use and modified time.',
    inputSchema: {}, annotations: ro,
  }, wrap(async () => json(store.list().map(summary))));

  server.registerTool('get_layout', {
    title: 'Get a layout', description: 'Returns one saved layout as studio JSON (.kls.json).',
    inputSchema: { name: z.string().describe('Layout name, as list_layouts gives it') }, annotations: ro,
  }, wrap(async ({ name }) => text(store.read(store.checkName(name)))));

  server.registerTool('export_layout', {
    title: 'Export a layout', description: 'Exports a saved layout to QMK keyboard.json, Vial vial.json or a QMK keymap.c, with the studio\'s own exporters.',
    inputSchema: {
      name: z.string(),
      format: z.enum(['qmk_keyboard_json', 'vial_json', 'qmk_keymap_c']),
    }, annotations: ro,
  }, wrap(async ({ name, format }) => text(studio.exportLayout(studio.normalize(readLayout(name)).layout, format))));

  server.registerTool('search_keycodes', {
    title: 'Search QMK keycodes', description: 'Searches the studio\'s QMK keycode list by code, label, alias or description.',
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(200).optional() }, annotations: ro,
  }, wrap(async ({ query, limit }) => json(studio.searchKeycodes(query).slice(0, limit ?? 40))));

  server.registerTool('list_presets', {
    title: 'List presets', description: 'Lists the studio\'s built-in starting layouts (60%, TKL, numpad). get_preset returns one in full.',
    inputSchema: {}, annotations: ro,
  }, wrap(async () => json(studio.getPresets().map((p) => ({ id: p.id, name: p.name, description: p.description, keys: p.layout.keys.length })))));

  server.registerTool('get_preset', {
    title: 'Get a preset', description: 'Returns a built-in preset layout as studio JSON, to start a new layout from.',
    inputSchema: { id: z.string() }, annotations: ro,
  }, wrap(async ({ id }) => {
    const p = studio.getPresets().find((x) => x.id === id);
    if (!p) throw new Error(`no preset ${id}`);
    return json(p.layout);
  }));

  server.registerTool('list_versions', {
    title: 'List earlier versions', description: 'Lists the earlier versions kept for a layout (one per overwrite) and deleted copies in trash.',
    inputSchema: { name: z.string() }, annotations: ro,
  }, wrap(async ({ name }) => json(store.versions(name))));

  server.registerTool('get_version', {
    title: 'Get an earlier version', description: 'Returns an earlier or deleted version of a layout, by the id list_versions gives. Save it with save_layout to restore it.',
    inputSchema: { name: z.string(), id: z.string() }, annotations: ro,
  }, wrap(async ({ name, id }) => text(store.readVersion(name, id))));

  server.registerTool('render_as', {
    title: 'Render a layout as a picture',
    description: 'Draws a saved layout (or a built-in preset) the way the studio shows it. output "raster" returns a PNG image that shows inline in chat; '
      + 'output "vector" returns SVG markup, which you can show the user as an SVG file or artifact. show picks what is printed on the keys: '
      + '"legends" (the printed legends, falling back to keycodes), "keycodes" (the QMK keycodes on one layer) or "matrix" (row and column).',
    inputSchema: {
      name: z.string().optional().describe('Saved layout name, as list_layouts gives it'),
      preset: z.string().optional().describe('Built-in preset id, as list_presets gives it, instead of name'),
      output: z.enum(['raster', 'vector']).describe('raster = PNG image, vector = SVG markup'),
      show: z.enum(['legends', 'keycodes', 'matrix']).optional().describe('What to print on the keys (default legends)'),
      layer: z.number().int().min(0).max(15).optional().describe('Layer for show "keycodes" (default 0)'),
      keyboard: z.enum(['ANSI', 'JIS']).optional().describe('Label style for keycodes (default ANSI)'),
      scale: z.number().min(0.5).max(4).optional().describe('PNG scale factor (default 2)'),
    }, annotations: ro,
  }, wrap(async ({ name, preset, output, show, layer, keyboard, scale }) => {
    if (!!name === !!preset) throw new Error('give either name or preset');
    let layout;
    if (preset) {
      const p = studio.getPresets().find((x) => x.id === preset);
      if (!p) throw new Error(`no preset ${preset}`);
      layout = studio.normalize(p.layout).layout;
    } else {
      layout = studio.normalize(readLayout(name)).layout;
    }
    const svg = renderSvg(layout, { show, layer, keyboard });
    const label = `${layout.name || name || preset}`;
    if (output === 'vector') {
      return { content: [
        { type: 'text', text: `SVG of ${label} (${(layout.keys || []).length} keys):` },
        { type: 'text', text: svg },
      ] };
    }
    const png = await rasterize(svg, scale ?? 2);
    return { content: [
      { type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: `PNG of ${label}, ${(layout.keys || []).length} keys.` },
    ] };
  }));

  if (!canWrite) return server;

  server.registerTool('save_layout', {
    title: 'Save a layout',
    description: 'Creates a layout, or replaces one when overwrite is true. The layout is checked and clamped by the studio\'s own validation; the version it replaces is kept.',
    inputSchema: { layout: LayoutSchema, overwrite: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, wrap(async ({ layout, overwrite }) => {
    const input = { ...layout, layerCount: layout.layerCount ?? 1, keys: layout.keys.map(withDefaults) };
    const r = saveLayout(input, { overwrite: !!overwrite });
    return text(`${r.replaced ? 'Replaced' : 'Created'} "${r.layout.name}" (${r.layout.keys.length} keys).${r.corrected ? ' Some values were out of range and were corrected; get_layout shows the saved values.' : ''}`);
  }));

  server.registerTool('edit_layout', {
    title: 'Edit a layout',
    description: 'Changes part of a saved layout: merge fields into keys by id, add keys, remove keys by id, and set layerCount, metadata, legendFont, rotationCenter or layoutOptions. The previous version is kept.',
    inputSchema: {
      name: z.string(),
      update_keys: z.array(z.looseObject({ id: z.string() })).optional().describe('Partial keys; each is merged into the key with the same id (legend, matrix and keycodes merge one level deep)'),
      add_keys: z.array(KeySchema).optional(),
      remove_key_ids: z.array(z.string()).optional(),
      set: z.looseObject({}).optional().describe('Top-level fields to set: layerCount, metadata, legendFont, rotationCenter, layoutOptions'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap(async ({ name, update_keys = [], add_keys = [], remove_key_ids = [], set = {} }) => {
    const l = readLayout(name);
    const byId = new Map(l.keys.map((k) => [String(k.id), k]));
    const missing = [...update_keys.map((u) => u.id), ...remove_key_ids].filter((id) => !byId.has(String(id)));
    if (missing.length) throw new Error(`no keys with id ${missing.join(', ')}`);
    for (const u of update_keys) {
      const k = byId.get(String(u.id));
      for (const [f, v] of Object.entries(u)) {
        if (['legend', 'matrix', 'keycodes'].includes(f) && v && typeof v === 'object') k[f] = { ...(k[f] || {}), ...v };
        else k[f] = v;
      }
    }
    const remove = new Set(remove_key_ids.map(String));
    l.keys = l.keys.filter((k) => !remove.has(String(k.id)));
    let next = l.keys.reduce((m, k) => Math.max(m, Number(k.id) || 0), 0);
    for (const k of add_keys) l.keys.push(withDefaults({ ...k, id: k.id ?? String(++next) }, 0));
    for (const f of ['layerCount', 'metadata', 'legendFont', 'rotationCenter', 'layoutOptions']) if (f in set) l[f] = set[f];
    if ('name' in set) throw new Error('use rename_layout to rename');
    const r = saveLayout(l, { overwrite: true, expectedName: l.name });
    return text(`Saved "${r.layout.name}": ${r.layout.keys.length} keys.${r.corrected ? ' Some values were out of range and were corrected.' : ''}`);
  }));

  server.registerTool('rename_layout', {
    title: 'Rename a layout', description: 'Renames a saved layout. Fails if the new name is taken.',
    inputSchema: { name: z.string(), new_name: z.string().min(1).max(50) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, wrap(async ({ name, new_name }) => {
    const l = readLayout(name);
    l.name = new_name.trim();
    if (l.name === name) return text('Same name; nothing to do.');
    const r = saveLayout(l, { overwrite: false, expectedName: l.name });
    store.remove(name);
    return text(`Renamed "${name}" to "${r.layout.name}". The old name's file is in trash.`);
  }));

  server.registerTool('delete_layout', {
    title: 'Delete a layout', description: 'Deletes a saved layout. The file moves to trash and can be restored with list_versions, get_version and save_layout.',
    inputSchema: { name: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, wrap(async ({ name }) => { store.remove(name); return text(`Deleted "${name}" (moved to trash).`); }));

  return server;
}

async function handleMcp(req, res, scopes) {
  const server = buildMcp(scopes);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

// ───────────────────────── app listener (mesh) ─────────────────────────

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', false);
app.use((req, res, next) => {
  res.set({
    'content-security-policy': "frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });
  next();
});
app.use((req, res, next) => {
  const h = req.headers;
  const peer = String(h['x-cs-peer'] || '');
  let why = null;
  if (String(h.host || '').toLowerCase() !== APP_HOST) why = [421, 'unknown Host'];
  else if (!OWNER_PEER_RE.test(peer)) why = [403, 'only the owner\'s devices can open this'];
  else if (!['GET', 'HEAD'].includes(req.method)) {
    const site = h['sec-fetch-site'];
    if (site && site !== 'same-origin') why = [403, 'cross-site request'];
    // A same-origin fetch under the studio's no-referrer policy sends `Origin: null`; Sec-Fetch-Site still says same-origin.
    else if (h.origin && h.origin.toLowerCase() !== APP_ORIGIN && !(h.origin === 'null' && site === 'same-origin')) why = [403, 'cross-origin request'];
  }
  if (!why) return next();
  console.warn(`app: refused ${peer || '-'} ${req.method} ${req.url}: ${why[1]}`);
  res.status(why[0]).json({ error: why[1] });
});

app.get('/api/health', (req, res) => res.json({ ok: true, version: VERSION }));
app.get('/api/layouts', (req, res) => {
  res.set('cache-control', 'no-store').json({ layouts: store.list().map((e) => ({ name: e.name, content: e.text, mtime: e.mtime })) });
});
app.put('/api/layouts/:name', express.text({ type: () => true, limit: store.MAX_BYTES }), (req, res) => {
  try {
    store.write(store.checkName(req.params.name), String(req.body ?? ''));
    console.log(`app: saved "${req.params.name}" from ${req.headers['x-cs-peer']}`);
    res.status(204).end();
  } catch (e) { fail(res, e); }
});
app.delete('/api/layouts/:name', (req, res) => {
  try {
    store.remove(store.checkName(req.params.name));
    console.log(`app: deleted "${req.params.name}" from ${req.headers['x-cs-peer']}`);
    res.status(204).end();
  } catch (e) { fail(res, e); }
});

// OAuth consent and Connections
const AUTH_PARAMS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];
const issuerFor = (host) => `https://${PUBLIC_HOSTS.includes(host) ? host : PUBLIC_HOSTS[0]}`;
const issuerForAuth = (r) => { try { return issuerFor(new URL(r.resource || r.client.issuer).host.toLowerCase()); } catch { return issuerFor(''); } };
const CSS = `body{margin:0;min-height:100vh;background:#0b0d10;color:#e6e8eb;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI","Apple SD Gothic Neo",sans-serif}
main{width:min(560px,calc(100% - 32px));margin:8vh auto 40px;padding:28px;background:#111418;border:1px solid #2e3440;border-radius:16px}
main.wide{width:min(900px,calc(100% - 32px))}h1{font-size:20px;margin:0 0 10px}h1 b{color:#6aa7ff}p{color:#9097a2}p b{color:#e6e8eb}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 16px;padding:14px 16px;background:#0b0d10;border:1px solid #222730;border-radius:10px}
dt{color:#5f6672}dd{margin:0}.warn{color:#d6a23a}form{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:22px}
button{height:38px;padding:0 16px;border-radius:7px;border:1px solid #2e3440;background:#171b21;color:#e6e8eb;cursor:pointer;font:inherit}
button.approve{background:#6aa7ff;border-color:#6aa7ff;color:#08111f;font-weight:650}a{color:#6aa7ff}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #222730;vertical-align:top}th{color:#5f6672;font-weight:500;font-size:12px}`;
const page = (title, body, wide = false) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="icon" href="/favicon.ico">
<style>${CSS}</style></head><body><main${wide ? ' class="wide"' : ''}>${body}</main></body></html>`;

function consentPage(r, params) {
  const host = new URL(r.redirect_uri).host;
  const known = /(^|\.)claude\.(ai|com)$/.test(host);
  const hidden = AUTH_PARAMS.filter((k) => params.get(k) !== null)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(params.get(k))}">`).join('');
  return page('Keyboard Layout Studio: approve connection', `
<h1>Connect <b>${esc(r.client.client_name)}</b>?</h1>
<p>It will reach your Keyboard Layout Studio layouts through <code>${esc(issuerForAuth(r))}/mcp</code>.
<b>Read only</b> lets it list, read and export layouts. <b>Read and write</b> also lets it create, edit, rename and delete them
(earlier versions and deleted layouts are kept on disk).</p>
<dl>
  <dt>Returns to</dt><dd><code>${esc(host)}</code>${known ? '' : ' <span class="warn">: not claude.ai, only approve if you started this</span>'}</dd>
  <dt>Client ID</dt><dd><code>${esc(r.client.client_id)}</code></dd>
  <dt>Registered</dt><dd>${new Date(r.client.created_at).toISOString().replace('T', ' ').slice(0, 16)} UTC</dd>
</dl>
<form method="post" action="/oauth/authorize">${hidden}
  <button name="decision" value="deny">Deny</button>
  <button name="decision" value="read">Allow read only</button>
  <button name="decision" value="write" class="approve">Allow read and write</button>
</form>
<p>Revoke it any time under <a href="/connections">Connections</a>.</p>`);
}
app.get('/oauth/authorize', (req, res) => {
  const params = new URL(req.originalUrl, APP_ORIGIN).searchParams;
  const r = oauth.parseAuthRequest(params);
  if (r.redirect) return res.redirect(303, r.redirect);
  if (!r.ok) return res.status(400).type('html').send(page('Cannot connect', `<h1>Can't connect</h1><p>${esc(r.fatal)}</p>`));
  res.set('cache-control', 'no-store').type('html').send(consentPage(r.req, params));
});
app.post('/oauth/authorize', express.urlencoded({ extended: false, limit: '64kb' }), (req, res) => {
  const params = new URLSearchParams();
  for (const k of AUTH_PARAMS) if (typeof req.body?.[k] === 'string') params.set(k, req.body[k]);
  const r = oauth.parseAuthRequest(params);
  if (r.redirect) return res.redirect(303, r.redirect);
  if (!r.ok) return res.status(400).type('html').send(page('Cannot connect', `<h1>Can't connect</h1><p>${esc(r.fatal)}</p>`));
  const d = req.body?.decision;
  console.log(`oauth: ${d === 'write' || d === 'read' ? `approved (${d})` : 'denied'} ${r.req.client.client_name} (${r.req.client.client_id}) by ${req.headers['x-cs-peer']}`);
  if (d !== 'write' && d !== 'read') return res.redirect(303, oauth.deny(r.req));
  res.redirect(303, oauth.approve(r.req, issuerForAuth(r.req), d === 'write'));
});
app.get('/connections', (req, res) => {
  const rows = oauth.listClients().map((c) => {
    const hosts = [...new Set(c.redirect_uris.map((u) => { try { return new URL(u).host; } catch { return u; } }))].join(', ');
    const status = c.revoked_at ? 'revoked' : c.approved_at ? `approved: ${c.scope?.includes(oauth.WRITE) ? 'read and write' : 'read only'}` : 'awaiting approval';
    const used = c.last_used_at ? new Date(c.last_used_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'never';
    const btn = c.revoked_at ? '' : `<form method="post" action="/connections/revoke" style="margin:0"><input type="hidden" name="id" value="${esc(c.client_id)}"><button>Revoke</button></form>`;
    return `<tr><td><b>${esc(c.client_name)}</b><br><code>${esc(c.client_id)}</code></td><td><code>${esc(hosts)}</code></td><td>${esc(status)}</td><td>${esc(used)}</td><td>${btn}</td></tr>`;
  }).join('') || '<tr><td colspan="5">No clients yet.</td></tr>';
  res.set('cache-control', 'no-store').type('html').send(page('Connections · Keyboard Layout Studio', `
<p><a href="/">← Studio</a></p><h1>Connections</h1>
<p>MCP clients that reach your layouts from the internet. Each was approved on one of your own devices; revoking cuts it off at once.</p>
<p>Endpoint: ${PUBLIC_HOSTS.map((h) => `<code>https://${esc(h)}/mcp</code>`).join(' ')}</p>
<table><thead><tr><th>Client</th><th>Returns to</th><th>Status</th><th>Last used</th><th></th></tr></thead><tbody>${rows}</tbody></table>`, true));
});
app.post('/connections/revoke', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
  if (typeof req.body?.id === 'string') {
    oauth.revokeClient(req.body.id);
    console.log(`oauth: revoked ${req.body.id} by ${req.headers['x-cs-peer']}`);
  }
  res.redirect(303, '/connections');
});

// The studio web app. index.html is never cached, so a rebuilt image is picked up at once.
app.use(express.static(WEB_DIR, { index: false, maxAge: '1h' }));
app.get(/.*/, (req, res) => res.set('cache-control', 'no-cache').sendFile(path.join(WEB_DIR, 'index.html')));

app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  if (res.headersSent) return;
  res.status(err.status || 500).json({ error: err.status ? err.message : 'internal error' });
});

// ───────────────────────── public listener (relay) ─────────────────────────

const pub = express();
pub.disable('x-powered-by');
const isAnthropic = (ip) => { const m = ip.match(/^160\.79\.(\d+)\./); return !!m && +m[1] >= 104 && +m[1] <= 111; }; // 160.79.104.0/21
const failures = new Map();
const calls = new Map();
const FAIL_LIMIT = 20;
const FAIL_WINDOW = 10 * 60_000;
const CALL_LIMIT = 300;
const failed = (ip) => {
  if (isAnthropic(ip)) return;
  const now = Date.now();
  let f = failures.get(ip);
  if (!f || f.reset < now) failures.set(ip, (f = { n: 0, reset: now + FAIL_WINDOW }));
  f.n += 1;
};
const blocked = (ip) => { const f = failures.get(ip); return !!f && f.reset > Date.now() && f.n >= FAIL_LIMIT; };
const overLimit = (id) => {
  const now = Date.now();
  let c = calls.get(id);
  if (!c || c.reset < now) calls.set(id, (c = { n: 0, reset: now + 60_000 }));
  return ++c.n > CALL_LIMIT;
};
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of failures) if (v.reset < now) failures.delete(k);
  for (const [k, v] of calls) if (v.reset < now) calls.delete(k);
  oauth.purgeExpired();
}, 10 * 60_000).unref();

pub.use((req, res, next) => {
  res.set('cache-control', 'no-store');
  const host = String(req.headers.host || '').toLowerCase();
  if (!PUBLIC_HOSTS.includes(host)) return res.status(421).json({ error: 'unknown Host' });
  req.issuer = `https://${host}`;
  // The relay strips any client-sent copy and sets it from its own accept; the proxy admits only the relay here.
  req.clientIp = String(req.headers['midway-client-ip'] || '').trim() || 'unknown';
  if (blocked(req.clientIp)) return res.status(429).set('retry-after', '600').json({ error: 'too many failed attempts' });
  next();
});
const meta = (req) => oauth.metadata(req.issuer, APP_ORIGIN, RESOURCE_NAME);
pub.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => res.json(meta(req).protectedResource));
pub.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], (req, res) => res.json(meta(req).authorizationServer));
const oauthRoute = (fn) => (req, res) => {
  try {
    fn(req, res);
  } catch (e) {
    if (!(e instanceof oauth.OAuthError)) throw e;
    failed(req.clientIp);
    console.warn(`oauth ${req.path} from ${req.clientIp}: ${e.error} (${e.description})`);
    e.send(res);
  }
};
const form = [express.urlencoded({ extended: false, limit: '64kb' }), express.json({ limit: '64kb' })];
pub.post('/oauth/register', express.json({ limit: '64kb' }), oauthRoute((req, res) => {
  const c = oauth.register(req.body || {}, req.issuer);
  console.log(`oauth: registered ${c.client_name} (${c.client_id}) from ${req.clientIp}, awaiting approval`);
  res.status(201).json(c);
}));
pub.post('/oauth/token', ...form, oauthRoute((req, res) => res.json(oauth.exchange(req.body || {}))));
pub.post('/oauth/revoke', ...form, (req, res) => { oauth.revokeToken(req.body?.token); res.status(200).end(); });
pub.all('/mcp', express.json({ limit: '4mb' }), async (req, res) => {
  const who = oauth.verifyAccess(req.headers.authorization);
  if (!who) {
    if (req.headers.authorization) failed(req.clientIp);
    return res.status(401)
      .set('www-authenticate', `Bearer resource_metadata="${req.issuer}/.well-known/oauth-protected-resource/mcp", scope="${oauth.SCOPES.join(' ')}"`)
      .json({ error: 'unauthorized' });
  }
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').json({ error: 'method not allowed' });
  if (Array.isArray(req.body)) {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch requests are not supported' } });
  }
  if (overLimit(who.client_id)) return res.status(429).set('retry-after', '60').json({ error: 'rate limited' });
  if (req.body?.method === 'tools/call') console.log(`mcp: ${who.client_name} from ${req.clientIp}: ${req.body?.params?.name}`);
  await handleMcp(req, res, who.scopes);
});
pub.use((req, res) => res.status(404).json({ error: 'not found' }));
pub.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  if (res.headersSent) return;
  res.status(err.status || 500).json({ error: err.status ? err.message : 'internal error' });
});

http.createServer(app).listen(PORT_APP, '0.0.0.0', () => console.log(`studio on :${PORT_APP} as ${APP_ORIGIN} (${VERSION})`));
http.createServer(pub).listen(PORT_PUBLIC, '0.0.0.0', () =>
  console.log(`public MCP on :${PORT_PUBLIC} as ${PUBLIC_HOSTS.map((h) => `https://${h}/mcp`).join(', ')}`));

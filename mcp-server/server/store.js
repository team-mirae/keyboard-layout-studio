// Layout store: one <name>.kls.json file per layout under DATA_DIR/layouts.
// Every overwrite keeps the previous file under history/, every delete moves the file to trash/,
// so nothing a client does here is lost for good.
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || '/data';
const LAYOUTS = path.join(DATA_DIR, 'layouts');
const HISTORY = path.join(DATA_DIR, 'history');
const TRASH = path.join(DATA_DIR, 'trash');
for (const d of [LAYOUTS, HISTORY, TRASH]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

export const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_VERSIONS = 30;

export class StoreError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** A layout name is its storage key (the browser app's `kls-layout-<name>`). */
export function checkName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new StoreError(400, 'layout name is required');
  if (name !== name.trim()) throw new StoreError(400, 'layout name has leading or trailing spaces');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new StoreError(400, 'layout name has control characters');
  if (Buffer.byteLength(encodeURIComponent(name)) > 180) throw new StoreError(400, 'layout name is too long');
  return name;
}
const fileOf = (name) => `${encodeURIComponent(checkName(name))}.kls.json`;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Parses stored or submitted text into a layout object, or throws. */
export function parseLayoutText(text) {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new StoreError(413, 'layout is larger than 2 MB');
  let v;
  try { v = JSON.parse(text); } catch { throw new StoreError(400, 'layout is not valid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray(v.keys)) {
    throw new StoreError(400, 'a layout is a JSON object with a keys array');
  }
  return v;
}

export function list() {
  const out = [];
  for (const f of fs.readdirSync(LAYOUTS)) {
    if (!f.endsWith('.kls.json')) continue;
    let name;
    try { name = decodeURIComponent(f.slice(0, -'.kls.json'.length)); } catch { continue; }
    const p = path.join(LAYOUTS, f);
    try {
      const text = fs.readFileSync(p, 'utf8');
      out.push({ name, text, mtime: fs.statSync(p).mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function exists(name) {
  return fs.existsSync(path.join(LAYOUTS, fileOf(name)));
}

export function read(name) {
  const p = path.join(LAYOUTS, fileOf(name));
  try { return fs.readFileSync(p, 'utf8'); } catch { throw new StoreError(404, `no layout named "${name}"`); }
}

/** Writes a layout, keeping the version it replaces. Returns true if it replaced one. */
export function write(name, text) {
  parseLayoutText(text);
  const f = fileOf(name);
  const p = path.join(LAYOUTS, f);
  let replaced = false;
  if (fs.existsSync(p)) {
    const old = fs.readFileSync(p, 'utf8');
    if (old === text) return true;
    const dir = path.join(HISTORY, f.slice(0, -'.kls.json'.length));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeAtomic(path.join(dir, `${stamp()}.kls.json`), old);
    const versions = fs.readdirSync(dir).sort();
    for (const v of versions.slice(0, Math.max(0, versions.length - KEEP_VERSIONS))) fs.rmSync(path.join(dir, v), { force: true });
    replaced = true;
  }
  writeAtomic(p, text);
  return replaced;
}

/** Moves a layout to trash/. */
export function remove(name) {
  const f = fileOf(name);
  const p = path.join(LAYOUTS, f);
  if (!fs.existsSync(p)) throw new StoreError(404, `no layout named "${name}"`);
  fs.renameSync(p, path.join(TRASH, `${stamp()}--${f}`));
}

/** Earlier versions of a layout (newest first) and deleted copies of it in trash/. */
export function versions(name) {
  const f = fileOf(name);
  const base = f.slice(0, -'.kls.json'.length);
  const dir = path.join(HISTORY, base);
  const hist = fs.existsSync(dir) ? fs.readdirSync(dir).sort().reverse().map((v) => ({ id: `history/${v}`, saved: v.slice(0, -'.kls.json'.length) })) : [];
  const trash = fs.readdirSync(TRASH).filter((t) => t.endsWith(`--${f}`)).sort().reverse()
    .map((t) => ({ id: `trash/${t}`, deleted: t.split('--')[0] }));
  return { history: hist, trash };
}

export function readVersion(name, id) {
  const f = fileOf(name);
  const base = f.slice(0, -'.kls.json'.length);
  let p;
  if (/^history\/[0-9TZ-]+\.kls\.json$/.test(id)) p = path.join(HISTORY, base, id.slice('history/'.length));
  else if (/^trash\/[0-9TZ-]+--/.test(id) && id.endsWith(`--${f}`) && !id.includes('/', 6)) p = path.join(TRASH, id.slice('trash/'.length));
  else throw new StoreError(400, 'unknown version id');
  try { return fs.readFileSync(p, 'utf8'); } catch { throw new StoreError(404, 'no such version'); }
}

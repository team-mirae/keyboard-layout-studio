// Stands in for the studio's src/services/presets.ts, which uses Vite's import.meta.glob.
// Reads the same src/presets/*.kls.json files, copied into the image at build time.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.PRESETS_DIR || '/app/presets';
let cache = null;

export function getPresets() {
  if (cache) return cache;
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.kls.json')).sort(); } catch {}
  cache = files.map((f) => {
    const layout = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const id = f.replace('.kls.json', '');
    return { id, name: layout.name || id, description: layout.metadata?.description || '', layout };
  });
  return cache;
}

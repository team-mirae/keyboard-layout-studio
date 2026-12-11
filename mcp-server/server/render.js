// Draws a layout as SVG, with the studio's own shape paths, legend offsets and keycode labels,
// and rasterizes it to PNG with resvg for clients that show images inline.
import { generateShapePath, getLegendOffset } from '@studio/data/shape-presets';
import { getKeycodeLabel } from '@studio/data/keycode-labels';
import { RENDERING } from '@studio/constants/rendering';

const U = RENDERING.KEY_UNIT; // 54 px per u
const PAD = RENDERING.KEY_PADDING; // 4 px
const MARGIN = 0.25 * U;
const FS = RENDERING.BASE_FONT_SIZE; // 10.8 px
const FONT = "'Noto Sans CJK JP', 'Noto Sans JP', 'Noto Sans', 'DejaVu Sans', sans-serif";
const C = { bg: '#1f2937', body: '#374151', bodyStroke: '#6b7280', top: '#4b5563', text: '#f9fafb', dim: '#9ca3af', accent: '#93c5fd' };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (v) => Math.round(v * 100) / 100;

/** Axis-aligned bounds of a key in px, rotation included. */
function bounds(k) {
  // The two enter shapes are drawn at a fixed size whatever the stored width and height.
  let w = k.width * U;
  let h = k.height * U;
  let ox = 0;
  if (k.shape === 'iso-enter') { ox = RENDERING.ISO_ENTER_OFFSET_X * U; w = 1.5 * U; h = 2 * U; }
  if (k.shape === 'big-ass-enter') { w = 2.25 * U; h = 2 * U; }
  const kw = k.width * U;
  const kh = k.height * U;
  const x = k.x * U;
  const y = k.y * U;
  const pts = [[ox, 0], [ox + w, 0], [ox + w, h], [ox, h]];
  const cx0 = kw / 2;
  const cy0 = kh / 2;
  const r = ((k.rotation || 0) * Math.PI) / 180;
  return pts.map(([px, py]) => {
    const dx = px - cx0;
    const dy = py - cy0;
    return [x + cx0 + dx * Math.cos(r) - dy * Math.sin(r), y + cy0 + dx * Math.sin(r) + dy * Math.cos(r)];
  });
}

function legendTexts(k, show, layer, keyboard) {
  const w = k.width * U;
  const h = k.height * U;
  const off = getLegendOffset(k.shape || 'rectangle', w, h);
  const ox = off.offsetX ?? 0;
  const oy = off.offsetY ?? 0;
  const out = [];
  const t = (x, y, s, anchor, size, color = C.text) => out.push(
    `<text x="${n(x + ox)}" y="${n(y + oy)}" font-size="${n(size)}" text-anchor="${anchor}" fill="${color}">${esc(s)}</text>`);
  const code = k.keycodes?.[layer] ?? k.keycodes?.[String(layer)];
  const label = code ? getKeycodeLabel(code, keyboard) : '';
  if (show === 'matrix') {
    const m = k.matrix || {};
    if (m.row !== undefined || m.col !== undefined) t(off.centerX, off.centerY + FS * 0.4, `R${m.row ?? '?'}C${m.col ?? '?'}`, 'middle', FS * 1.1, C.accent);
    return out;
  }
  if (show === 'keycodes') {
    if (label) t(off.centerX, off.centerY + FS * 0.4, label, 'middle', label.length > 6 ? FS * 0.85 : FS * 1.1);
    return out;
  }
  const L = k.legend || {};
  const has = Object.values(L).some((v) => v);
  if (!has) {
    if (label) t(off.centerX, off.centerY + FS * 0.4, label, 'middle', FS * 1.1, C.dim);
    return out;
  }
  const left = PAD * 2;
  const right = (k.shape === 'iso-enter' ? 1.5 * U : k.shape === 'big-ass-enter' ? 2.25 * U : w) - PAD * 2;
  const mid = off.centerX;
  const top = PAD + FS * 1.25;
  const cy = off.centerY + FS * 0.4;
  const bottom = h - PAD * 2.2;
  const pos = {
    topLeft: [left, top, 'start'], topCenter: [mid, top, 'middle'], topRight: [right, top, 'end'],
    centerLeft: [left, cy, 'start'], center: [mid, cy, 'middle'], centerRight: [right, cy, 'end'],
    bottomLeft: [left, bottom, 'start'], bottomCenter: [mid, bottom, 'middle'], bottomRight: [right, bottom, 'end'],
  };
  for (const [p, [x, y, a]] of Object.entries(pos)) if (L[p]) t(x, y, L[p], a, p === 'center' ? FS * 1.3 : FS);
  return out;
}

function keySvg(k, show, layer, keyboard) {
  const w = k.width * U;
  const h = k.height * U;
  const shape = k.shape || 'rectangle';
  const tr = `translate(${n(k.x * U)}, ${n(k.y * U)})${k.rotation ? ` rotate(${n(k.rotation)}, ${n(w / 2)}, ${n(h / 2)})` : ''}`;
  let body;
  if (shape === 'circle') {
    body = `<ellipse cx="${n(w / 2)}" cy="${n(h / 2)}" rx="${n((w - 4) / 2)}" ry="${n((h - 4) / 2)}" fill="${C.body}" stroke="${C.bodyStroke}" stroke-width="2"/>`
      + `<ellipse cx="${n(w / 2)}" cy="${n(h / 2 - 2)}" rx="${n((w - 16) / 2)}" ry="${n((h - 18) / 2)}" fill="${C.top}"/>`;
  } else if (shape === 'rectangle') {
    body = `<rect x="2" y="2" width="${n(w - 4)}" height="${n(h - 4)}" rx="4" fill="${C.body}" stroke="${C.bodyStroke}" stroke-width="2"/>`
      + `<rect x="${PAD + 2}" y="${PAD}" width="${n(w - 2 * PAD - 4)}" height="${n(h - 2 * PAD - 6)}" rx="3" fill="${C.top}"/>`;
  } else {
    const p = generateShapePath(shape, w, h, PAD);
    body = `<path d="${p.bodyPath}" fill="${C.body}" stroke="${C.bodyStroke}" stroke-width="2"/><path d="${p.topPath}" fill="${C.top}"/>`;
  }
  return `<g transform="${tr}">${body}${legendTexts(k, show, layer, keyboard).join('')}</g>`;
}

/**
 * @param layout a sanitized studio layout
 * @param opts { show: 'legends' | 'keycodes' | 'matrix', layer: number, keyboard: 'ANSI' | 'JIS', title: boolean }
 */
export function renderSvg(layout, opts = {}) {
  const show = opts.show || 'legends';
  const layer = opts.layer ?? 0;
  const keyboard = opts.keyboard || 'ANSI';
  const keys = layout.keys || [];
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const k of keys) for (const [x, y] of bounds(k)) {
    minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  if (!keys.length) { minX = 0; minY = 0; maxX = 4 * U; maxY = U; }
  const titleH = opts.title === false ? 0 : 28;
  const W = maxX - minX + 2 * MARGIN;
  const H = maxY - minY + 2 * MARGIN + titleH;
  const caption = `${layout.name || 'untitled'}  ·  ${show === 'keycodes' ? `layer ${layer} keycodes` : show === 'matrix' ? 'matrix' : 'legends'}  ·  ${keys.length} keys`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(W)}" height="${n(H)}" viewBox="0 0 ${n(W)} ${n(H)}" font-family="${esc(FONT)}">`
    + `<rect width="100%" height="100%" fill="${C.bg}"/>`
    + (titleH ? `<text x="${MARGIN}" y="20" font-size="13" fill="${C.dim}">${esc(caption)}</text>` : '')
    + `<g transform="translate(${n(MARGIN - minX)}, ${n(MARGIN - minY + titleH)})">`
    + keys.map((k) => keySvg(k, show, layer, keyboard)).join('')
    + (keys.length ? '' : `<text x="0" y="${U / 2}" font-size="14" fill="${C.dim}">No keys</text>`)
    + '</g></svg>';
}

let Resvg = null;
/** PNG bytes for an SVG, at `scale` times its size (capped at 4000 px wide). */
export async function rasterize(svg, scale = 2) {
  if (!Resvg) ({ Resvg } = await import('@resvg/resvg-js'));
  const width = Number(/width="([\d.]+)"/.exec(svg)?.[1] || 800);
  const target = Math.min(4000, Math.round(width * scale));
  const r = new Resvg(svg, {
    fitTo: { mode: 'width', value: target },
    font: { loadSystemFonts: true, defaultFontFamily: 'Noto Sans CJK JP' },
  });
  return r.render().asPng();
}

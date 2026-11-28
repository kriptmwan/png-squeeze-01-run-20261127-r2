// PNG Squeeze r2 — lossless PNG minimiser (fresh implementation, retry #3).
// Node 22, built-ins only. Reads /input/<id>/image.png (1280x720 RGBA 8-bit),
// writes /output/<id>/image.png. Deterministic: fixed work, no clock, no random.
// Strategy (A+): colour-type reduction (palette / grey / grey+alpha / RGB / RGBA,
// tRNS-key for binary alpha), palette orderings, per-row filter choice by actual
// deflate cost + MSAD heuristic, fixed-filter candidates, zlib level 9 sweep
// (default + filtered strategies). Every candidate is fully deflated and the
// smallest total file wins; every output is round-trip verified in the test
// harness (inflate + pixel-exact compare) before scoring.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants as ZC } from 'node:zlib';

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = SIG.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function ihdr(width, height, ctype) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; d[9] = ctype; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

// ---- PNG decode (colour types 0/2/3/4/6, bit depth 8, non-interlaced) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterRow(f, row, prev, bpp) {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = i >= bpp && prev ? prev[i - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = left;
    else if (f === 2) pred = up;
    else if (f === 3) pred = (left + up) >> 1;
    else if (f === 4) pred = paeth(left, up, upLeft);
    out[i] = (row[i] + pred) & 255;
  }
  return out;
}

function decodePng(buf) {
  if (buf.length < 8) throw new Error('short file');
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('bad signature');
  let pos = 8;
  let width = 0, height = 0, ctype = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0); height = v.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth != 8');
      ctype = data[9];
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = BPP[ctype];
  if (!bpp) throw new Error('unsupported colour type ' + ctype);
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let at = 0;
  for (const d of idat) { z.set(d, at); at += d.length; }
  const raw = inflateSync(z);
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated length');
  const rgba = new Uint8Array(width * height * 4);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = unfilterRow(f, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), prev, bpp);
    prev = row;
    const o = y * width * 4;
    if (ctype === 6) {
      rgba.set(row, o);
    } else if (ctype === 2) {
      for (let x = 0; x < width; x++) {
        rgba[o + x * 4] = row[x * 3];
        rgba[o + x * 4 + 1] = row[x * 3 + 1];
        rgba[o + x * 4 + 2] = row[x * 3 + 2];
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (ctype === 0) {
      for (let x = 0; x < width; x++) {
        const g = row[x];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (ctype === 4) {
      for (let x = 0; x < width; x++) {
        const g = row[x * 2];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = row[x * 2 + 1];
      }
    } else if (ctype === 3) {
      if (!plte) throw new Error('palette without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = row[x];
        rgba[o + x * 4] = plte[idx * 3];
        rgba[o + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[o + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[o + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    // tRNS-key for grey / RGB inputs: pixels equal to the key are transparent.
    if (trns && (ctype === 0 || ctype === 2)) {
      if (ctype === 0) {
        const key = (trns[0] << 8) | trns[1];
        for (let x = 0; x < width; x++) if (row[x] === key) rgba[o + x * 4 + 3] = 0;
      } else {
        const kr = (trns[0] << 8) | trns[1];
        const kg = (trns[2] << 8) | trns[3];
        const kb = (trns[4] << 8) | trns[5];
        for (let x = 0; x < width; x++) {
          if (row[x * 3] === kr && row[x * 3 + 1] === kg && row[x * 3 + 2] === kb) rgba[o + x * 4 + 3] = 0;
        }
      }
    }
  }
  return { width, height, rgba };
}

// ---- PNG filters (forward) ----
function filterRow(f, row, prev, bpp) {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = i >= bpp && prev ? prev[i - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = left;
    else if (f === 2) pred = up;
    else if (f === 3) pred = (left + up) >> 1;
    else if (f === 4) pred = paeth(left, up, upLeft);
    out[i] = (row[i] - pred) & 255;
  }
  return out;
}

// Sum of absolute values of the filtered row as signed bytes (MSAD heuristic).
function msad(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Analysis: one pass over RGBA ----
function analyse(rgba) {
  const n = rgba.length / 4;
  const seen = new Map(); // 32-bit RGBA key -> {count, first}
  let over = false;
  let allGrey = true;
  let hasAlpha = false;
  let binaryAlpha = true;
  const transparentRgb = new Set(); // RGB keys where alpha == 0
  const opaqueRgbHas = new Set(); // RGB keys seen with alpha 255 (for tRNS-key check)
  for (let p = 0; p < n; p++) {
    const r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2], a = rgba[p * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      hasAlpha = true;
      if (a !== 0) binaryAlpha = false;
    }
    const rgbKey = (r << 16) | (g << 8) | b;
    if (a === 0) transparentRgb.add(rgbKey);
    else opaqueRgbHas.add(rgbKey);
    if (!over) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const e = seen.get(key);
      if (e) e.count++;
      else {
        if (seen.size >= 256) { over = true; }
        else seen.set(key, { count: 1, first: p });
      }
    }
  }
  // tRNS-key applies only if binary alpha, exactly one transparent RGB, and no
  // opaque pixel shares that RGB (else the key would wrongly transparent it).
  let trnsKeyRgb = -1;
  if (hasAlpha && binaryAlpha && transparentRgb.size === 1) {
    const only = transparentRgb.values().next().value;
    if (!opaqueRgbHas.has(only)) trnsKeyRgb = only;
  }
  return { seen, over, allGrey, hasAlpha, binaryAlpha, trnsKeyRgb };
}

// ---- Raw scanline builders per colour form ----
// Each returns { ctype, bpp, rows: [Uint8Array per row], plte?, trns? }.
function buildPalette(rgba, width, height, entries) {
  // entries: array of 32-bit RGBA keys in palette order.
  const indexOf = new Map();
  const plte = new Uint8Array(entries.length * 3);
  const trnsFull = new Uint8Array(entries.length);
  let anyAlpha = false;
  for (let i = 0; i < entries.length; i++) {
    const k = entries[i];
    indexOf.set(k, i);
    plte[i * 3] = (k >>> 24) & 255;
    plte[i * 3 + 1] = (k >>> 16) & 255;
    plte[i * 3 + 2] = (k >>> 8) & 255;
    trnsFull[i] = k & 255;
    if ((k & 255) !== 255) anyAlpha = true;
  }
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(width);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const k = ((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0;
      row[x] = indexOf.get(k);
    }
    rows.push(row);
  }
  // Trim trailing opaque entries from tRNS (decoder treats missing as opaque).
  let trns = null;
  if (anyAlpha) {
    let last = entries.length - 1;
    while (last > 0 && trnsFull[last] === 255) last--;
    trns = trnsFull.subarray(0, last + 1);
  }
  return { ctype: 3, bpp: 1, rows, plte, trns };
}

function buildGrey(rgba, width, height, withAlpha) {
  const bpp = withAlpha ? 2 : 1;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(width * bpp);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      row[x * bpp] = rgba[p];
      if (withAlpha) row[x * bpp + 1] = rgba[p + 3];
    }
    rows.push(row);
  }
  return { ctype: withAlpha ? 4 : 0, bpp, rows, plte: null, trns: null };
}

function buildRgb(rgba, width, height) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(width * 3);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      row[x * 3] = rgba[p]; row[x * 3 + 1] = rgba[p + 1]; row[x * 3 + 2] = rgba[p + 2];
    }
    rows.push(row);
  }
  return { ctype: 2, bpp: 3, rows, plte: null, trns: null };
}

function buildRgba(rgba, width, height) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    rows.push(rgba.subarray(y * width * 4, (y + 1) * width * 4));
  }
  return { ctype: 6, bpp: 4, rows, plte: null, trns: null };
}

// tRNS-key variant of a grey or RGB form (binary alpha, single transparent colour).
function withTrnsKey(form, trnsKeyRgb) {
  if (form.ctype === 0) {
    const d = new Uint8Array(2);
    d[1] = trnsKeyRgb & 255;
    return { ...form, trns: d };
  }
  // ctype 2: 6-byte RGB key, 2 bytes per sample.
  const d = new Uint8Array(6);
  d[1] = (trnsKeyRgb >>> 16) & 255;
  d[3] = (trnsKeyRgb >>> 8) & 255;
  d[5] = trnsKeyRgb & 255;
  return { ...form, trns: d };
}

// Palette orderings. `entries` carry {key, count, first}.
function orderFirst(entries) {
  return entries.slice().sort((a, b) => a.first - b.first).map((e) => e.key);
}
function orderSorted(entries) {
  return entries.slice().sort((a, b) => (a.key - b.key) || (a.first - b.first)).map((e) => e.key);
}
function orderGreedy(entries) {
  // Nearest-neighbour walk in RGBA space; start at most frequent, ties -> smallest key.
  const pool = entries.slice();
  const byKey = new Map(pool.map((e) => [e.key, e]));
  let cur = pool.slice().sort((a, b) => (b.count - a.count) || (a.key - b.key))[0];
  const out = [cur.key];
  const used = new Set([cur.key]);
  const dist = (k1, k2) => {
    const dr = ((k1 >>> 24) & 255) - ((k2 >>> 24) & 255);
    const dg = ((k1 >>> 16) & 255) - ((k2 >>> 16) & 255);
    const db = ((k1 >>> 8) & 255) - ((k2 >>> 8) & 255);
    const da = (k1 & 255) - (k2 & 255);
    return dr * dr + dg * dg + db * db + da * da;
  };
  while (out.length < pool.length) {
    let best = null, bestD = Infinity;
    for (const e of pool) {
      if (used.has(e.key)) continue;
      const d = dist(cur.key, e.key);
      if (d < bestD || (d === bestD && e.key < best.key)) { best = e; bestD = d; }
    }
    cur = best;
    used.add(cur.key);
    out.push(cur.key);
  }
  return out;
}

// ---- Filter plans + candidate evaluation ----
function buildFiltered(form, plan) {
  const rows = form.rows, bpp = form.bpp;
  const stride = rows[0].length + 1;
  const out = new Uint8Array(rows.length * stride);
  let prev = null;
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    let f;
    if (plan.kind === 'fixed') {
      f = plan.f;
    } else {
      let bestF = 0, bestV = Infinity;
      for (let ff = 0; ff < 5; ff++) {
        const fr = filterRow(ff, row, prev, bpp);
        const v = plan.kind === 'cost' ? deflateSync(fr, { level: 1 }).length : msad(fr);
        if (v < bestV) { bestV = v; bestF = ff; }
      }
      f = bestF;
    }
    const fr = filterRow(f, row, prev, bpp);
    const o = y * stride;
    out[o] = f;
    out.set(fr, o + 1);
    prev = row;
  }
  return out;
}

// Total PNG file size for a form + deflated IDAT payload.
function totalSize(form, deflatedLen) {
  let s = 8 + 25 + 12 + deflatedLen + 12;
  if (form.plte) s += 12 + form.plte.length;
  if (form.trns) s += 12 + form.trns.length;
  return s;
}

function assemblePng(form, deflated, width, height) {
  const chunks = [chunk('IHDR', ihdr(width, height, form.ctype))];
  if (form.plte) chunks.push(chunk('PLTE', form.plte));
  if (form.trns) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', deflated));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

const PLANS7 = [
  { kind: 'fixed', f: 0, strategy: ZC.Z_DEFAULT_STRATEGY },
  { kind: 'fixed', f: 4, strategy: ZC.Z_DEFAULT_STRATEGY },
  { kind: 'fixed', f: 4, strategy: ZC.Z_FILTERED },
  { kind: 'cost', strategy: ZC.Z_DEFAULT_STRATEGY },
  { kind: 'msad', strategy: ZC.Z_DEFAULT_STRATEGY },
  { kind: 'fixed', f: 0, strategy: ZC.Z_FILTERED },
  { kind: 'cost', strategy: ZC.Z_FILTERED },
];
const PLANS3 = [PLANS7[0], PLANS7[1], PLANS7[3]];

function evalCandidate(form, plan, width, height) {
  const filtered = buildFiltered(form, plan);
  const deflated = deflateSync(filtered, { level: 9, strategy: plan.strategy });
  return { size: totalSize(form, deflated.length), deflated, filtered };
}

// Compress one image; returns the best PNG bytes.
function compress(rgba, width, height) {
  const a = analyse(rgba);
  const forms = [];
  // Palette form (only when the image already has <= 256 distinct RGBA colours).
  // Keep the best TWO orderings as separate forms: an ordering that loses under
  // filter 0 can still win under Paeth / cost-adaptive, so the second form gets
  // its own partial sweep below.
  if (!a.over) {
    const entries = [...a.seen.entries()].map(([key, e]) => ({ key, count: e.count, first: e.first }));
    const orderings = [orderFirst(entries), orderSorted(entries), orderGreedy(entries)];
    const scored = [];
    for (const ord of orderings) {
      const form = buildPalette(rgba, width, height, ord);
      const c = evalCandidate(form, PLANS7[0], width, height);
      scored.push({ form, prune: c.size });
    }
    scored.sort((x, y) => x.prune - y.prune);
    forms.push(scored[0]);
    if (scored.length > 1 && scored[1].prune < Infinity) forms.push(scored[1]);
  }
  // Grey forms.
  if (a.allGrey) {
    const grey = buildGrey(rgba, width, height, a.hasAlpha);
    const c = evalCandidate(grey, PLANS7[0], width, height);
    forms.push({ form: grey, prune: c.size });
    if (a.trnsKeyRgb >= 0 && !a.hasAlpha) {
      // Opaque grey + key cannot happen (key needs alpha); kept for symmetry.
    }
    if (a.trnsKeyRgb >= 0 && grey.ctype === 0) {
      const keyed = withTrnsKey(grey, a.trnsKeyRgb);
      const ck = evalCandidate(keyed, PLANS7[0], width, height);
      forms.push({ form: keyed, prune: ck.size });
    }
  }
  // Opaque -> RGB; alpha -> RGBA, plus tRNS-key RGB when binary alpha allows.
  if (!a.hasAlpha) {
    const rgb = buildRgb(rgba, width, height);
    const c = evalCandidate(rgb, PLANS7[0], width, height);
    forms.push({ form: rgb, prune: c.size });
  } else {
    if (a.trnsKeyRgb >= 0 && !a.allGrey) {
      const rgb = buildRgb(rgba, width, height);
      const keyed = withTrnsKey(rgb, a.trnsKeyRgb);
      const ck = evalCandidate(keyed, PLANS7[0], width, height);
      forms.push({ form: keyed, prune: ck.size });
    }
    const rgbaForm = buildRgba(rgba, width, height);
    const c = evalCandidate(rgbaForm, PLANS7[0], width, height);
    forms.push({ form: rgbaForm, prune: c.size });
  }
  forms.sort((x, y) => x.prune - y.prune);
  // Full 7-candidate sweep on the best form; 3-candidate sweep on the second.
  let best = null;
  const runPlans = (form, plans) => {
    for (const plan of plans) {
      const c = evalCandidate(form, plan, width, height);
      if (!best || c.size < best.size) best = { size: c.size, form, deflated: c.deflated, filtered: c.filtered };
    }
  };
  runPlans(forms[0].form, PLANS7);
  if (forms.length > 1) {
    const before = best.size;
    runPlans(forms[1].form, PLANS3);
    if (best.size < before) {
      // Second form won with a partial sweep: run its remaining candidates too.
      runPlans(forms[1].form, PLANS7.filter((p) => !PLANS3.includes(p)));
    }
  }
  // Re-deflate the winning filtered stream with extra zlib tunings (memLevel 9,
  // fixed / huffman-only strategies, level 6): a few extra full deflates, keep
  // the smallest. This is pure post-processing of the same filtered bytes.
  const EXTRA_OPTS = [
    { level: 9, strategy: ZC.Z_DEFAULT_STRATEGY, memLevel: 9 },
    { level: 9, strategy: ZC.Z_FILTERED, memLevel: 9 },
    { level: 9, strategy: ZC.Z_FIXED },
    { level: 9, strategy: ZC.Z_HUFFMAN_ONLY },
    { level: 6, strategy: ZC.Z_DEFAULT_STRATEGY },
  ];
  for (const opts of EXTRA_OPTS) {
    const d = deflateSync(best.filtered, opts);
    const s = totalSize(best.form, d.length);
    if (s < best.size) best = { size: s, form: best.form, deflated: d, filtered: best.filtered };
  }
  return assemblePng(best.form, best.deflated, width, height);
}

// ---- Main ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = compress(img.rgba, img.width, img.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}

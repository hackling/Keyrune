#!/usr/bin/env node
/**
 * Sync Keyrune with Scryfall's set list.
 *
 *  1. Fetches every set from the Scryfall API.
 *  2. For each distinct Scryfall set icon, finds the Keyrune glyph that draws it:
 *       - a manual equivalent in tools/scryfall.json ("equivalents"),
 *       - a Keyrune class named after the icon,
 *       - a glyph previously imported from Scryfall ("glyphs"),
 *       - an existing glyph with an identical shape (auto-detected),
 *       - Keyrune's glyph for another set that uses the icon,
 *     otherwise the icon is new: its SVG is downloaded to svg/<icon>.svg and it is
 *     given the next free codepoint in the fork's private range (U+EF00 onwards).
 *  3. Writes less/scryfall.less with a class for every new glyph, an alias class for
 *     every Scryfall set code Keyrune doesn't already have, and one for every Scryfall
 *     icon name that isn't a set code.
 *
 * Imported glyphs that upstream Keyrune later adds under the same name are dropped.
 *
 * Run `node tools/build-font.js` afterwards to add the new glyphs to the font files.
 */
const fs = require('fs');
const path = require('path');
const { raster, iou } = require('./lib/raster');

const ROOT = path.join(__dirname, '..');
const MANIFEST = path.join(__dirname, 'scryfall.json');
const UA = { 'User-Agent': 'keyrune-scryfall-sync/1.0', Accept: 'application/json' };
const RANGE_START = 0xef00;
const AUTO_MATCH = 0.98; // shape IoU at/above which an icon is treated as an existing glyph
const REVIEW_MATCH = 0.85; // shape IoU at/above which a new icon is flagged for review

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iconCode = (uri) => uri.match(/\/sets\/([^/?]+)\.svg/)[1];

async function get(url, type = 'json') {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  await sleep(100); // Scryfall asks for 50-100ms between requests
  return type === 'json' ? res.json() : res.text();
}

/** Every `.@{ss-prefix}-x` class in the Less sources, excluding our generated file. */
function keyruneClasses() {
  const classes = new Set();
  const glyphOf = new Map();
  for (const f of fs.readdirSync(path.join(ROOT, 'less'))) {
    if (!f.endsWith('.less') || f === 'scryfall.less') continue;
    const src = fs.readFileSync(path.join(ROOT, 'less', f), 'utf8');
    for (const m of src.matchAll(/\.@\{ss-prefix\}-([a-z0-9_-]+)/g)) classes.add(m[1]);
    if (f !== 'icons.less') continue;
    // Rules may list several selectors across lines: `.ss-a:before, // A\n.ss-b:before { content: "\e600"; }`
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replaceAll('.@{ss-prefix}-', '.ss-'); // the prefix's braces would confuse the rule split
    for (const rule of code.matchAll(/([^{}]+)\{\s*content:\s*"\\([0-9a-f]+)"/g))
      for (const sel of rule[1].matchAll(/\.ss-([a-z0-9_-]+):before/g))
        if (!glyphOf.has(sel[1])) glyphOf.set(sel[1], rule[2]);
  }
  return { classes, glyphOf };
}

function fontGlyphs() {
  const font = fs.readFileSync(path.join(ROOT, 'fonts/keyrune.svg'), 'utf8');
  const out = [];
  for (const m of font.matchAll(/<glyph unicode="&#x([0-9a-f]+);" glyph-name="([^"]*)"[^>]*? d="([^"]*)"/g)) {
    if (parseInt(m[1], 16) >= RANGE_START) continue;
    out.push({ cp: m[1], name: m[2], r: raster(m[3], { flipY: true }) });
  }
  return out;
}

function svgRaster(svg) {
  const d = [...svg.matchAll(/<path[^>]*\sd="([^"]*)"/g)].map((m) => m[1]).join(' ');
  return raster(d, { evenodd: /evenodd/.test(svg) });
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  manifest.equivalents ||= {};
  manifest.glyphs ||= {};

  const sets = [];
  for (let url = 'https://api.scryfall.com/sets'; url; ) {
    const page = await get(url);
    sets.push(...page.data);
    url = page.has_more ? page.next_page : null;
  }
  console.log(`Scryfall: ${sets.length} sets`);

  const byIcon = new Map();
  for (const s of sets) {
    const ic = iconCode(s.icon_svg_uri);
    if (!byIcon.has(ic)) byIcon.set(ic, []);
    byIcon.get(ic).push(s);
  }
  for (const list of byIcon.values()) list.sort((a, b) => (a.released_at || '').localeCompare(b.released_at || ''));

  const { classes, glyphOf } = keyruneClasses();
  let glyphs = null; // lazily rasterised font glyphs
  let nextCp = Math.max(RANGE_START - 1, ...Object.values(manifest.glyphs).map((g) => parseInt(g.cp, 16))) + 1;

  const target = new Map(); // icon -> { cp, via }
  const added = [];
  const review = [];
  const pending = []; // svg files to write once every icon has resolved
  // Glyphs we imported that upstream has since added under the same name are upstream's now
  for (const ic of Object.keys(manifest.glyphs))
    if (glyphOf.has(ic)) {
      console.log(`  ${ic}: upstream Keyrune now has this glyph, dropping the imported copy`);
      delete manifest.glyphs[ic];
    }

  for (const [ic, list] of byIcon) {
    if (manifest.equivalents[ic]) {
      const cls = manifest.equivalents[ic];
      if (!glyphOf.has(cls)) throw new Error(`equivalent ${ic} -> ${cls}: no such Keyrune class`);
      target.set(ic, { cp: glyphOf.get(cls), via: cls });
      continue;
    }
    if (glyphOf.has(ic)) {
      target.set(ic, { cp: glyphOf.get(ic), via: ic });
      continue;
    }
    if (manifest.glyphs[ic]) {
      target.set(ic, { cp: manifest.glyphs[ic].cp, via: ic });
      continue;
    }
    // Prefer the glyph that draws exactly what Scryfall shows...
    const svg = await get(list[0].icon_svg_uri.split('?')[0], 'text');
    glyphs ||= fontGlyphs();
    const r = svgRaster(svg);
    const [best] = glyphs.map((g) => ({ g, s: iou(r, g.r) })).sort((a, b) => b.s - a.s);
    const cls = best && [...glyphOf].find(([, cp]) => cp === best.g.cp)?.[0];
    if (best && cls && best.s >= AUTO_MATCH) {
      manifest.equivalents[ic] = cls;
      target.set(ic, { cp: best.g.cp, via: cls });
      console.log(`  ${ic}: identical to existing glyph ${cls} (IoU ${best.s.toFixed(2)}), recorded as equivalent`);
      continue;
    }
    // ...then Keyrune's own glyph for a set that uses this icon (Keyrune's drawing may differ)...
    const sibling = list.map((s) => s.code).find((c) => glyphOf.has(c));
    if (sibling) {
      target.set(ic, { cp: glyphOf.get(sibling), via: sibling });
      continue;
    }
    // ...otherwise it's a symbol Keyrune doesn't have yet.
    if (best && cls && best.s >= REVIEW_MATCH) review.push(`${ic} looks like ${cls} (IoU ${best.s.toFixed(2)})`);
    const cp = (nextCp++).toString(16);
    const file = path.join(ROOT, 'svg', `${ic}.svg`);
    if (fs.existsSync(file)) throw new Error(`svg/${ic}.svg already exists but no Keyrune class maps to it; resolve by hand`);
    pending.push([file, svg]);
    manifest.glyphs[ic] = { cp, name: (list.find((s) => s.code === ic) || list[0]).name };
    target.set(ic, { cp, via: ic });
    added.push(ic);
  }

  for (const [file, svg] of pending) fs.writeFileSync(file, svg);

  // Generate less/scryfall.less
  const L = [];
  L.push('/**', ' * Generated by tools/scryfall-sync.js from the Scryfall set list. Do not edit by hand.', ' */', '');
  L.push('/**', ' * Set symbols imported from Scryfall (https://scryfall.com) */', '');
  for (const [ic, g] of Object.entries(manifest.glyphs).sort((a, b) => a[1].cp.localeCompare(b[1].cp)))
    if (!classes.has(ic)) L.push(`.@{ss-prefix}-${ic}:before { content: "\\${g.cp}"; } // ${g.name}`);
  L.push('', '/**', ' * Aliases: Scryfall set codes mapped to the symbol Scryfall uses for them */', '');
  const aliases = sets
    .filter((s) => !classes.has(s.code) && !manifest.glyphs[s.code])
    .sort((a, b) => a.code.localeCompare(b.code));
  for (const s of aliases) {
    const t = target.get(iconCode(s.icon_svg_uri));
    L.push(`.@{ss-prefix}-${s.code}:before { content: "\\${t.cp}"; } // ${s.name} (${t.via})`);
  }
  const setCodes = new Set(sets.map((s) => s.code));
  const iconNames = [...byIcon.keys()].filter((ic) => !classes.has(ic) && !setCodes.has(ic) && !manifest.glyphs[ic]).sort();
  L.push('', '/**', ' * Scryfall icon names (the file name in icon_svg_uri) that aren\'t set codes */', '');
  for (const ic of iconNames) {
    const t = target.get(ic);
    L.push(`.@{ss-prefix}-${ic}:before { content: "\\${t.cp}"; } // Scryfall icon ${ic} (${t.via})`);
  }
  fs.writeFileSync(path.join(ROOT, 'less/scryfall.less'), L.join('\n') + '\n');
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');

  const uncovered = sets.filter((s) => !classes.has(s.code)).length;
  console.log(`Keyrune already covers ${sets.length - uncovered} set codes`);
  console.log(`New glyphs this run: ${added.length ? added.join(', ') : 'none'}`);
  console.log(`Glyphs imported from Scryfall in total: ${Object.keys(manifest.glyphs).length}`);
  console.log(`Alias classes written: ${aliases.length} set codes, ${iconNames.length} icon names`);
  if (review.length) {
    console.log('\nNew icons that resemble an existing glyph. If they really are the same, move them');
    console.log('from "glyphs" to "equivalents" in tools/scryfall.json, delete svg/<icon>.svg, and re-run:');
    for (const r of review) console.log('  ' + r);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

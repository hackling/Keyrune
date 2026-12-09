#!/usr/bin/env node
/**
 * Add the glyphs listed in tools/scryfall.json (drawn from svg/<icon>.svg) to
 * fonts/keyrune.svg, then regenerate keyrune.ttf/.woff/.woff2/.eot from it.
 *
 * Glyphs in the fork's private range (U+EF00 onwards) are replaced on every run,
 * so this is safe to re-run; everything else in the font is left as IcoMoon made it.
 */
const fs = require('fs');
const path = require('path');
const svgpath = require('svgpath');
const svg2ttf = require('svg2ttf');
const ttf2woff = require('ttf2woff');
const ttf2eot = require('ttf2eot');
const wawoff2 = require('wawoff2');
const { flatten, winding } = require('./lib/raster');

const ROOT = path.join(__dirname, '..');
const FONTS = path.join(ROOT, 'fonts');
const RANGE_START = 0xef00;
const MAX_W = 1024; // fit glyphs inside 1024 × 960 units...
const MAX_H = 960;
const MID_Y = 448; // ...centred on the font's vertical middle (ascent 960, descent -64)

const fmt = (n) => +n.toFixed(3);

/** Split an absolute, arc-free path into contours of explicit segments. */
function contours(d) {
  const out = [];
  let cur = null;
  svgpath(d).abs().unarc().unshort().iterate((s, i, x, y) => {
    const c = s[0];
    if (c === 'M') return out.push((cur = { start: [s[1], s[2]], segs: [] }));
    if (c === 'Z') return;
    if (!cur) out.push((cur = { start: [x, y], segs: [] }));
    if (c === 'L') cur.segs.push({ ctrl: [], end: [s[1], s[2]] });
    else if (c === 'H') cur.segs.push({ ctrl: [], end: [s[1], y] });
    else if (c === 'V') cur.segs.push({ ctrl: [], end: [x, s[1]] });
    else if (c === 'C') cur.segs.push({ ctrl: [[s[1], s[2]], [s[3], s[4]]], end: [s[5], s[6]] });
    else if (c === 'Q') cur.segs.push({ ctrl: [[s[1], s[2]]], end: [s[3], s[4]] });
    else throw new Error(`unexpected path command ${c}`);
  });
  return out.filter((k) => k.segs.length);
}

function toD(k) {
  const p = (pt) => `${fmt(pt[0])} ${fmt(pt[1])}`;
  return (
    `M${p(k.start)}` +
    k.segs.map((s) => (s.ctrl.length === 2 ? 'C' : s.ctrl.length === 1 ? 'Q' : 'L') + [...s.ctrl, s.end].map(p).join(' ')).join('') +
    'Z'
  );
}

function reverse(k) {
  const pts = [k.start, ...k.segs.map((s) => s.end)];
  return {
    start: pts[pts.length - 1],
    segs: k.segs.map((s, i) => ({ ctrl: [...s.ctrl].reverse(), end: pts[i] })).reverse(),
  };
}

const area = (poly) => poly.reduce((a, [x, y], i) => a + x * poly[(i + 1) % poly.length][1] - poly[(i + 1) % poly.length][0] * y, 0);

/**
 * Fonts fill with the nonzero rule. Rewind an even-odd shape so that each contour's
 * direction alternates with how deeply it's nested, which gives the same result.
 */
function evenOddToNonzero(ks) {
  const polys = ks.map((k) => flatten(toD(k))[0]);
  return ks.map((k, i) => {
    const [x, y] = polys[i][0];
    const depth = polys.filter((p, j) => j !== i && winding([p], x, y) !== 0).length;
    const ccw = area(polys[i]) > 0;
    return ccw === (depth % 2 === 0) ? k : reverse(k);
  });
}

function glyphPath(file) {
  const svg = fs.readFileSync(file, 'utf8');
  if (/transform=|<(circle|rect|ellipse|polygon|polyline|line|use)\b/.test(svg))
    throw new Error(`${file}: only untransformed <path> elements are supported`);
  let ks = [];
  for (const m of svg.matchAll(/<path\b([^>]*)>/g)) {
    const d = m[1].match(/\sd="([^"]*)"/)[1];
    const fill = m[1].match(/\sfill="([^"]*)"/);
    if (fill && !/^(#000(000)?|black|currentColor)$/i.test(fill[1])) throw new Error(`${file}: non-black fill ${fill[1]}`);
    let pk = contours(d);
    if (/fill-rule="evenodd"/.test(m[1]) || /<svg[^>]*fill-rule="evenodd"/.test(svg)) pk = evenOddToNonzero(pk);
    ks = ks.concat(pk);
  }
  const all = ks.flatMap((k) => flatten(toD(k)).flat());
  const xs = all.map((p) => p[0]);
  const ys = all.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const s = Math.min(MAX_W / (x1 - x0), MAX_H / (y1 - y0));
  // SVG y runs down, font y runs up: flip, then centre vertically on MID_Y
  const d = svgpath(ks.map(toD).join(''))
    .translate(-x0, -(y0 + y1) / 2)
    .scale(s, -s)
    .translate(0, MID_Y)
    .round(3)
    .toString();
  return { d, width: Math.ceil((x1 - x0) * s) };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'scryfall.json'), 'utf8'));
  let font = fs.readFileSync(path.join(FONTS, 'keyrune.svg'), 'utf8');

  const ours = (font.match(/<glyph unicode="&#x([0-9a-f]+);"/g) || []).filter((g) => parseInt(g.match(/x([0-9a-f]+)/)[1], 16) >= RANGE_START);
  if (!ours.length && !Object.keys(manifest.glyphs).length) {
    console.log('No Scryfall glyphs to add; leaving the font files untouched');
    return;
  }
  font = font.replace(/[ \t]*<glyph unicode="&#x([0-9a-f]+);"[^>]*\/>\n?/g, (g, cp) => (parseInt(cp, 16) >= RANGE_START ? '' : g));
  const add = Object.entries(manifest.glyphs)
    .sort((a, b) => a[1].cp.localeCompare(b[1].cp))
    .map(([ic, g]) => {
      const { d, width } = glyphPath(path.join(ROOT, 'svg', `${ic}.svg`));
      const adv = width > 1024 ? ` horiz-adv-x="${width}"` : '';
      return `<glyph unicode="&#x${g.cp};" glyph-name="${ic}" data-tags="${g.name.replace(/[&"<>]/g, '')}"${adv} d="${d}" />\n`;
    });
  font = font.replace('</font>', add.join('') + '</font>');
  fs.writeFileSync(path.join(FONTS, 'keyrune.svg'), font);

  const ttf = Buffer.from(svg2ttf(font, { version: font.match(/"version": "Version ([\d.]+)"/)?.[1] }).buffer);
  fs.writeFileSync(path.join(FONTS, 'keyrune.ttf'), ttf);
  fs.writeFileSync(path.join(FONTS, 'keyrune.woff'), Buffer.from(ttf2woff(new Uint8Array(ttf)).buffer));
  fs.writeFileSync(path.join(FONTS, 'keyrune.woff2'), Buffer.from(await wawoff2.compress(ttf)));
  fs.writeFileSync(path.join(FONTS, 'keyrune.eot'), Buffer.from(ttf2eot(new Uint8Array(ttf)).buffer));
  console.log(`Built fonts with ${add.length} Scryfall glyphs (${font.match(/<glyph /g).length} glyphs in total)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Build docs/sets.html: every Keyrune set class on a release-date timeline, with a
 * fuzzy finder. Set names, dates and types come from the Scryfall API; which glyph
 * each code uses comes from less/icons.less and less/scryfall.less.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const UA = { 'User-Agent': 'keyrune-scryfall-sync/1.0', Accept: 'application/json' };

/** Each `.@{ss-prefix}-code:before` in a Less file, with the `// comment` on its line. */
function lessClasses(file) {
  const out = new Map();
  for (const line of fs.readFileSync(path.join(ROOT, 'less', file), 'utf8').split('\n')) {
    const m = line.match(/^\.@\{ss-prefix\}-([a-z0-9_-]+):before[^/]*(?:\/\/\s*(.*))?$/);
    if (m && !out.has(m[1])) out.set(m[1], (m[2] || '').trim());
  }
  return out;
}

async function main() {
  const sets = [];
  for (let url = 'https://api.scryfall.com/sets'; url; ) {
    const res = await fetch(url, { headers: UA });
    if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
    const page = await res.json();
    sets.push(...page.data);
    url = page.has_more ? page.next_page : null;
  }

  const native = lessClasses('icons.less');
  const fromScryfall = lessClasses('scryfall.less');
  const imported = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(__dirname, 'scryfall.json'), 'utf8')).glyphs));
  const byCode = new Map(sets.map((s) => [s.code, s]));

  const rows = [];
  for (const s of sets) {
    let src;
    let via = '';
    if (native.has(s.code)) src = 'k';
    else if (imported.has(s.code)) src = 'n';
    else if (fromScryfall.has(s.code)) {
      src = 'a';
      via = (fromScryfall.get(s.code).match(/\(([^()]+)\)$/) || [])[1] || '';
    } else continue;
    rows.push({
      c: s.code,
      n: s.name,
      d: s.released_at || '',
      t: s.set_type.replace(/_/g, ' '),
      p: s.parent_set_code || '',
      k: s.card_count,
      g: s.digital ? 1 : 0,
      s: src,
      v: via,
    });
  }
  // Keyrune classes Scryfall doesn't have (unofficial sets, alternate codes, guild symbols...)
  for (const [code, comment] of native)
    if (!byCode.has(code)) rows.push({ c: code, n: comment || code, d: '', t: 'keyrune only', p: '', k: 0, g: 0, s: 'o', v: '' });

  const tpl = fs.readFileSync(path.join(__dirname, 'showcase.template.html'), 'utf8');
  const html = tpl
    .replace('/*__DATA__*/[]', JSON.stringify(rows).replace(/</g, '\\u003c'))
    .replace('__GENERATED__', new Date().toISOString().slice(0, 10));
  fs.writeFileSync(path.join(ROOT, 'docs/sets.html'), html);
  console.log(`Wrote docs/sets.html with ${rows.length} set codes`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

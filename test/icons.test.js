'use strict';
// Logo d'AURUM : toutes les adresses d'icônes portent la même version (sinon navigateurs, téléphones
// et messageries gardent l'ancien logo) et chaque fichier existe, à la taille annoncée.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel));
const pngSize = (buf) => ({ w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), alpha: buf[25] === 4 || buf[25] === 6 });
function jpegSize(buf) {
  for (let i = 2; i < buf.length;) {
    const type = buf[i + 1];
    if (type >= 0xc0 && type <= 0xc3) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

test('Icônes et image de partage : une seule version partout, fichiers présents', () => {
  const sources = ['public/index.html', 'public/manifest.webmanifest', 'public/sw.js', 'public/js/install.js', 'public/js/notify.js', 'public/js/components/player.js', 'src/share.js'];
  const seen = [];
  for (const rel of sources) {
    for (const m of read(rel).toString().matchAll(/\/(img\/[\w.-]+|favicon\.ico|apple-touch-icon\.png)\?v=([\w-]+)/g)) seen.push({ rel, file: m[1], v: m[2] });
  }
  for (const rel of sources) assert.ok(seen.some((s) => s.rel === rel), `aucune adresse d’icône versionnée dans ${rel}`);
  assert.deepEqual([...new Set(seen.map((s) => s.v))].length, 1, `versions différentes : ${[...new Set(seen.map((s) => `${s.rel} ${s.v}`))].join(', ')}`);
  for (const s of seen) assert.ok(fs.existsSync(path.join(ROOT, 'public', s.file)), `${s.file} (cité dans ${s.rel}) introuvable`);
});

test('Icônes de l’appli : tailles exactes, plein cadre pour l’iPhone et Android', () => {
  const manifest = JSON.parse(read('public/manifest.webmanifest'));
  for (const icon of manifest.icons) {
    const [w, h] = icon.sizes.split('x').map(Number);
    const size = pngSize(read(path.join('public', icon.src.split('?')[0])));
    assert.deepEqual([size.w, size.h], [w, h], icon.src);
    // L'icône « maskable » est découpée par le téléphone : aucun coin transparent
    if (icon.purpose === 'maskable') assert.equal(size.alpha, false, 'icône maskable sans transparence');
  }
  const apple = pngSize(read('public/apple-touch-icon.png'));
  assert.deepEqual([apple.w, apple.h, apple.alpha], [180, 180, false], 'iPhone : 180 px, sans transparence (sinon coins noirs)');
  assert.deepEqual(Object.values(pngSize(read('public/img/favicon-32.png'))).slice(0, 2), [32, 32]);
  const badge = pngSize(read('public/img/badge-96.png'));
  assert.deepEqual([badge.w, badge.h, badge.alpha], [96, 96, true], 'badge des notifications : silhouette sur fond transparent');
  // favicon.ico : 16, 32 et 48 px
  const ico = read('public/favicon.ico');
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256).sort((a, b) => a - b);
  assert.deepEqual(sizes, [16, 32, 48]);
  assert.match(read('public/img/favicon.svg').toString(), /viewBox="0 0 1024 1024"/);
  // Image des liens partagés : 1200 × 630, comme annoncé dans la page
  assert.deepEqual(jpegSize(read('public/img/og.jpg')), { w: 1200, h: 630 });
  const html = read('public/index.html').toString();
  assert.match(html, /og:image:width" content="1200"/);
  assert.match(html, /og:image:height" content="630"/);
});

'use strict';
// Page d'entrée : le mur de vraies vidéos. Quelles publications il montre (avec une image, 5 au
// plus, une vidéo légère au milieu) et quel émoji sert d'autocollant. Le module de la page est
// chargé avec le reste de l'application réduit au minimum.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let L; // js/views/landing.js
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibz-landing-'));
  fs.mkdirSync(path.join(dir, 'views'));
  fs.mkdirSync(path.join(dir, 'components'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', 'views', 'landing.js'), path.join(dir, 'views', 'landing.js'));
  const stubs = {
    'router.js': 'export const safePath = (p, d) => p || d;\n',
    'api.js': 'export const api = { get: async () => ({}) };\nexport const enc = encodeURIComponent;\n',
    'dom.js': 'export const h = () => ({});\nexport const icon = () => ({});\nexport const avatar = () => ({});\nexport const logoMark = () => ({});\nexport const syncThemeColor = () => {};\nexport const verifiedMark = () => ({});\n',
    'prefetch.js': 'export const goodNetwork = () => true;\n',
    'install.js': 'export const installButton = (make) => make(() => {});\n',
    'components/invite.js': 'export const rememberInvite = () => {};\nexport const pendingInvite = () => null;\n',
    'components/video.js': 'export const noSave = (e) => e;\nexport const preloadVideo = () => null;\nexport const relaxPreload = () => {};\nexport const setSource = () => {};\nexport const PRIO = { later: 2 };\n',
  };
  for (const [f, src] of Object.entries(stubs)) fs.writeFileSync(path.join(dir, f), src);
  L = await import(pathToFileURL(path.join(dir, 'views', 'landing.js')).href);
});

const MB = 1024 * 1024;
const vid = (id, size) => ({ id, body: '', video: { url: `/media/v/${id}.mp4`, poster: `/media/${id}.jpg`, size } });
const photo = (id) => ({ id, body: '', images: [`/media/${id}.jpg`] });
const text = (id) => ({ id, body: 'juste du texte', images: [] });

test('mur : seulement les publications avec une image, 5 au plus', () => {
  const wall = L.pickWall([text(1), vid(2, 20 * MB), photo(3), text(4), vid(5, 30 * MB), vid(6, 40 * MB), vid(7, 50 * MB), vid(8, 60 * MB)]);
  assert.deepEqual(wall.map((p) => p.id), [2, 3, 5, 6, 7]);
  assert.deepEqual(L.pickWall([]), []);
  assert.deepEqual(L.pickWall(undefined), []);
  assert.deepEqual(L.pickWall([text(1), text(2)]), []);
});

test('mur : au milieu, la première vidéo assez légère pour jouer (10 Mo au plus)', () => {
  // Déjà en tête : l'ordre du fil est gardé
  assert.deepEqual(L.pickWall([vid(1, 6 * MB), vid(2, 9 * MB), vid(3, 15 * MB)]).map((p) => p.id), [1, 2, 3]);
  // Plus loin : elle passe au milieu, les autres gardent leur ordre
  assert.deepEqual(L.pickWall([vid(1, 15 * MB), photo(2), vid(3, 9 * MB), vid(4, 6 * MB)]).map((p) => p.id), [3, 1, 2, 4]);
  // Même au-delà des 5 premières
  assert.deepEqual(L.pickWall([vid(1, 15 * MB), vid(2, 16 * MB), vid(3, 17 * MB), vid(4, 18 * MB), vid(5, 19 * MB), vid(6, 20 * MB), vid(7, 7 * MB)]).map((p) => p.id), [7, 1, 2, 3, 4]);
  // Aucune vidéo légère : l'ordre du fil, et l'image seulement au milieu
  assert.deepEqual(L.pickWall([vid(1, 15 * MB), photo(2), vid(3, 11 * MB)]).map((p) => p.id), [1, 2, 3]);
  // Taille inconnue : jamais choisie pour jouer
  assert.deepEqual(L.pickWall([vid(1, 15 * MB), vid(2, 0)]).map((p) => p.id), [1, 2]);
});

test('autocollant : le premier vrai émoji de la publication', () => {
  assert.equal(L.firstEmoji('Ce soir on fait vibrer la salle 🎧🔥'), '🎧');
  assert.equal(L.firstEmoji('Premier vrai jour de neige ❄️ #neige'), '❄️');
  assert.equal(L.firstEmoji('Bravo 👍🏽 !'), '👍🏽');
  assert.equal(L.firstEmoji('Allez 🇫🇷 !'), '🇫🇷');
  assert.equal(L.firstEmoji('La famille 👨‍👩‍👧 au complet'), '👨‍👩‍👧');
  assert.equal(L.firstEmoji('AURUM™, © et ® ne sont pas des émojis'), null);
  assert.equal(L.firstEmoji('rien ici'), null);
  assert.equal(L.firstEmoji(''), null);
  assert.equal(L.firstEmoji(null), null);
});

'use strict';
// Accès à la caméra : la question « Autoriser ? » vient du navigateur. AURUM repère quand le
// téléphone la repose et montre où la régler une fois pour toutes, avec les étapes exactes de cet
// appareil. Le module du navigateur est chargé dans un faux navigateur.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const saved = new Map();
const nav = { userAgent: '', platform: '', maxTouchPoints: 0, standalone: undefined, permissions: undefined };
let homeScreen = false;
const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
define('navigator', nav);
define('localStorage', { getItem: (k) => (saved.has(k) ? saved.get(k) : null), setItem: (k, v) => saved.set(k, String(v)), removeItem: (k) => saved.delete(k) });
define('matchMedia', (q) => ({ matches: q.includes('standalone') && homeScreen }));
define('location', { host: 'aurum.test' });

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';

function as(ua, { standalone = false, platform = '', touch = 0 } = {}) {
  nav.userAgent = ua;
  nav.platform = platform;
  nav.maxTouchPoints = touch;
  nav.standalone = standalone || undefined;
  homeScreen = standalone;
}

let cam;
test.before(async () => {
  // Module du navigateur, chargé tel quel ; dom.js réduit au minimum (l'affichage n'est pas essayé ici)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibz-cam-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', 'camaccess.js'), path.join(dir, 'camaccess.js'));
  fs.writeFileSync(path.join(dir, 'dom.js'), 'export const h = () => ({});\nexport const icon = () => ({});\nexport const modal = () => ({});\n');
  cam = await import(pathToFileURL(path.join(dir, 'camaccess.js')).href);
});

test('reconnaît l’iPhone (Safari ou écran d’accueil), l’iPad, Android et l’ordinateur', () => {
  as(IPHONE);
  assert.equal(cam.device(), 'iphone');
  as(IPHONE, { standalone: true });
  assert.equal(cam.device(), 'iphone-app');
  as(MAC, { platform: 'MacIntel', touch: 5 });
  assert.equal(cam.device(), 'iphone', 'iPad (se présente comme un Mac)');
  as(MAC, { platform: 'MacIntel' });
  assert.equal(cam.device(), 'other');
  as(ANDROID);
  assert.equal(cam.device(), 'android');
});

test('sait si le navigateur va poser la question, sans jamais retenir la caméra', async () => {
  const states = { camera: 'granted', microphone: 'granted' };
  nav.permissions = {
    query: async ({ name }) => {
      if (!(name in states)) throw new TypeError(`${name} inconnu`);
      return { state: states[name] };
    },
  };
  assert.equal(await cam.willAsk(), false, 'déjà autorisé pour toujours');
  states.camera = 'prompt';
  assert.equal(await cam.willAsk(), true);
  Object.assign(states, { camera: 'granted', microphone: 'prompt' });
  assert.equal(await cam.willAsk(), true, 'le micro est demandé avec la caméra');
  assert.equal(await cam.willAsk({ audio: false }), false, 'micro déjà ouvert : seule la caméra compte');
  delete states.microphone;
  assert.equal(await cam.willAsk(), null, 'état du micro inconnu');
  nav.permissions = undefined;
  assert.equal(await cam.willAsk(), null, 'navigateur qui ne dit rien');

  // Un navigateur qui tarde à répondre ne bloque pas l'ouverture
  const t0 = Date.now();
  assert.equal(await cam.askedBefore(new Promise(() => {})), null);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(await cam.askedBefore(Promise.resolve(true)), true);
  assert.equal(await cam.askedBefore(Promise.reject(new Error('x'))), null);
});

test('l’astuce n’apparaît que si la question revient, et plus une fois vue', () => {
  saved.clear();
  assert.equal(cam.noteAsked(false, 2000), false, 'pas de question');
  assert.equal(cam.noteAsked(null, 2000), false, 'impossible à savoir');
  assert.equal(cam.noteAsked(true, 200), false, 'ouverte trop vite pour une vraie réponse');
  assert.equal(saved.get('vibz:cam-asked'), undefined);
  assert.equal(cam.noteAsked(true, 2000), false, 'première question : normal');
  assert.equal(cam.noteAsked(true, 1500), true, 'deuxième : le téléphone ne retient pas la réponse');
  assert.equal(cam.noteAsked(true, 1500), true, 'toujours proposée tant qu’elle n’a pas été vue');
  saved.set('vibz:cam-tip', '1');
  assert.equal(cam.noteAsked(true, 1500), false, 'astuce déjà vue');
});

test('donne le bon réglage selon le téléphone', () => {
  const all = (dev) => {
    const s = cam.steps(dev, 'aurum.test');
    return [s.intro, ...s.list, s.note].join(' ');
  };
  assert.match(all('iphone'), /Réglages du site web/);
  assert.match(all('iphone'), /Appareil photo et Micro sur « Autoriser »/);
  assert.match(all('iphone-app'), /écran d’accueil/);
  assert.match(all('iphone-app'), /Réglages → Apps → Safari/);
  assert.match(all('android'), /Paramètres des sites/);
  assert.match(all('android'), /aurum\.test/);
  assert.match(all('android'), /Demander à chaque fois/);
  assert.match(all('other'), /icône à gauche de l’adresse/);
  for (const dev of ['iphone', 'iphone-app', 'android', 'other']) assert.match(cam.deniedText(dev, 'aurum.test'), /Réessayer/);
});

test('dit simplement pourquoi la caméra ne s’ouvre pas', () => {
  as(IPHONE);
  const denied = cam.cameraError({ name: 'NotAllowedError' });
  assert.equal(denied.denied, true);
  assert.match(denied.text, /Réglages du site web/);
  as(ANDROID);
  assert.match(cam.cameraError({ name: 'NotAllowedError' }).text, /Paramètres des sites/);
  assert.equal(cam.cameraError({ name: 'NotReadableError' }).busy, true, 'caméra prise par un appel ou une autre appli');
  assert.equal(cam.cameraError({ name: 'NotFoundError' }).title, 'Aucune caméra trouvée');
  assert.equal(cam.cameraError(new TypeError('mediaDevices absent')).denied, undefined);
});

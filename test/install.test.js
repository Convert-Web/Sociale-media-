'use strict';
// Bouton « Installer l'appli » : chaque appareil reçoit la bonne façon d'installer AURUM (la vraie
// installation du navigateur, ou le guide pas à pas), et le bouton disparaît une fois l'appli
// installée. Le module du navigateur est chargé dans un faux navigateur, une fois par appareil.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
let standalone = false;
const nav = { userAgent: '', platform: '', maxTouchPoints: 0 };
define('navigator', nav);
define('matchMedia', (q) => ({ matches: standalone && q.includes('standalone') }));
define('location', { host: 'aurum.test', href: 'https://aurum.test/rejoindre?par=zoe' });
const doc = new EventTarget();
doc.querySelector = () => null;
define('document', doc);

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const IPHONE_26 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/138.0.7204.156 Mobile/15E148 Safari/604.1';
const INSTAGRAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22F76 Instagram 385.0.0.31.75 (iPhone14,5; iOS 18_5; fr_FR; fr; scale=3.00; 1170x2532)';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36';
const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
const MAC_SAFARI_OLD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Safari/605.1.15';
const WIN_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const WIN_FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:141.0) Gecko/20100101 Firefox/141.0';

let dir;
let n = 0;
// Ce que le module affiche : fenêtres ouvertes, petits messages, liens copiés
const sheets = [];
const toasts = [];
const copied = [];
define('__sheets', sheets);
define('__toasts', toasts);
define('__copied', copied);

// Le module lit l'appareil à son chargement : un chargement neuf par appareil
async function device(ua, { chromium = false, touch = 0, platform = '', installed = false } = {}) {
  nav.userAgent = ua;
  nav.maxTouchPoints = touch;
  nav.platform = platform;
  standalone = installed;
  const win = {};
  if (chromium) win.onbeforeinstallprompt = null;
  define('window', win);
  sheets.length = 0;
  return import(`${pathToFileURL(path.join(dir, 'install.js')).href}?appareil=${++n}`);
}

// Texte d'un élément (faux DOM : { tag, props, children })
const text = (node) => (node == null ? '' : typeof node === 'string' ? node : (node.children || []).map(text).join(''));
const lastSheet = () => {
  const s = sheets.at(-1);
  return s && { title: s.title, body: text(s.body), footer: s.footer };
};
const buttons = (node, out = []) => {
  if (node && typeof node === 'object') {
    if (node.tag === 'button') out.push(node);
    for (const c of node.children || []) buttons(c, out);
  }
  return out;
};

test.before(() => {
  // Module du navigateur, chargé tel quel ; dom.js et la feuille réduits au minimum
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibz-install-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', 'install.js'), path.join(dir, 'install.js'));
  fs.writeFileSync(
    path.join(dir, 'dom.js'),
    [
      'export const h = (tag, props, ...children) => ({ tag, props: props || {}, dataset: {}, hidden: false, children: children.flat(Infinity).filter((c) => c != null && c !== false) });',
      "export const icon = (name) => ({ tag: 'icon', props: { name }, children: [] });",
      'export const toast = (m) => globalThis.__toasts.push(m);',
      'export const copyWithToast = (t) => globalThis.__copied.push(t);',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(dir, 'components'));
  fs.writeFileSync(path.join(dir, 'components', 'sheet.js'), 'export const openSheet = (o) => globalThis.__sheets.push(o);\nexport const closeSheet = () => {};\n');
});

test('iPhone (Safari) : guide Partager → « Sur l’écran d’accueil » → « Ajouter »', async () => {
  const m = await device(IPHONE);
  assert.equal(m.canInstall(), true);
  await m.installApp();
  const s = lastSheet();
  assert.equal(s.title, 'Installer AURUM');
  assert.match(s.body, /Touche le bouton Partager/);
  assert.match(s.body, /En bas de l’écran, dans la barre de Safari/);
  assert.match(s.body, /Choisis « Sur l’écran d’accueil »/);
  assert.match(s.body, /Touche « Ajouter »/);
  assert.match(s.body, /aurum\.test/, 'l’adresse du site est rappelée');
});

test('iOS 26 : le bouton Partager peut être rangé sous « ••• »', async () => {
  const m = await device(IPHONE_26);
  await m.installApp();
  assert.match(lastSheet().body, /Tu ne le vois pas \? Touche d’abord •••.*à côté de l’adresse/);
});

test('iPad : le bouton Partager est en haut à droite', async () => {
  const m = await device(IPAD, { platform: 'MacIntel', touch: 5 });
  assert.equal(m.canInstall(), true);
  await m.installApp();
  assert.match(lastSheet().body, /En haut à droite de Safari/);
});

test('Chrome sur iPhone : Partager dans la barre d’adresse', async () => {
  const m = await device(IPHONE_CHROME);
  await m.installApp();
  const s = lastSheet();
  assert.match(s.body, /Dans la barre d’adresse de Chrome/);
  assert.match(s.body, /Sur l’écran d’accueil/);
});

test('Instagram : rouvrir dans Safari, avec le lien à copier (invitation comprise)', async () => {
  const m = await device(INSTAGRAM);
  assert.equal(m.canInstall(), true);
  await m.installApp();
  const s = lastSheet();
  assert.match(s.body, /rien ne s’installe/);
  assert.match(s.body, /Ouvrir dans Safari/);
  const copy = buttons(s.footer).find((b) => /Copier le lien/.test(text(b)));
  assert.ok(copy, 'bouton « Copier le lien »');
  copy.props.onclick();
  assert.deepEqual(copied, ['https://aurum.test/rejoindre?par=zoe']);
});

test('Android : la vraie fenêtre d’installation du navigateur, puis « en cours »', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const m = await device(ANDROID, { chromium: true });
  let prompted = 0;
  let changes = 0;
  const count = () => changes++;
  document.addEventListener('vibz:install', count);
  window.__vibzInstall = { prompt: async () => prompted++, userChoice: Promise.resolve({ outcome: 'accepted' }) };
  await m.installApp();
  document.removeEventListener('vibz:install', count);
  assert.equal(prompted, 1, 'fenêtre du navigateur ouverte une fois');
  assert.equal(window.__vibzInstall, null, 'une demande ne sert qu’une fois');
  assert.ok(changes >= 1, 'les boutons sont prévenus');
  const s = lastSheet();
  assert.match(s.body, /Installation en cours/);
  assert.match(s.body, /sur ton écran d’accueil/);
});

test('Android : installation refusée, rien ne s’ouvre ; sans demande, le guide du menu ⋮', async () => {
  let m = await device(ANDROID, { chromium: true });
  window.__vibzInstall = { prompt: async () => {}, userChoice: Promise.resolve({ outcome: 'dismissed' }) };
  await m.installApp();
  assert.equal(sheets.length, 0);
  assert.equal(m.canInstall(), true, 'le bouton reste proposé');
  m = await device(ANDROID, { chromium: true });
  await m.installApp();
  const s = lastSheet();
  assert.match(s.body, /Ouvre le menu du navigateur ⋮/);
  assert.match(s.body, /Ajouter à l’écran d’accueil/);
  assert.match(s.body, /Confirme avec « Installer »/);
});

test('Ordinateur : Chrome et Edge (icône d’installation), Safari sur Mac (Dock), pas Firefox', async () => {
  let m = await device(WIN_CHROME, { chromium: true });
  assert.equal(m.canInstall(), true);
  await m.installApp();
  assert.match(lastSheet().body, /icône d’installation/);
  assert.match(m.installHint(), /propre fenêtre/);
  m = await device(MAC_SAFARI);
  assert.equal(m.canInstall(), true);
  await m.installApp();
  assert.match(lastSheet().body, /« Ajouter au Dock »/);
  m = await device(MAC_SAFARI_OLD);
  assert.equal(m.canInstall(), false, 'Safari 16 ne sait pas installer');
  m = await device(WIN_FIREFOX);
  assert.equal(m.canInstall(), false, 'Firefox sur ordinateur n’installe rien');
});

test('Déjà installée : plus aucun bouton', async () => {
  let m = await device(IPHONE, { installed: true });
  assert.equal(m.canInstall(), false);
  const el = m.installButton((open) => ({ tag: 'button', props: { onclick: open }, dataset: {}, hidden: false, children: [] }));
  assert.equal(el.hidden, true);
  // Installée pendant la visite (Android) : les boutons se cachent aussitôt
  m = await device(ANDROID, { chromium: true });
  const btn = m.installButton((open) => ({ tag: 'button', props: { onclick: open }, dataset: {}, hidden: false, isConnected: true, children: [] }));
  assert.equal(btn.hidden, false);
  window.__vibzInstalled = true;
  document.dispatchEvent(new Event('vibz:install'));
  assert.equal(btn.hidden, true);
  assert.equal(m.canInstall(), false);
});

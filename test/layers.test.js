'use strict';
// Bouton retour du téléphone (Android, geste retour) : il ferme d'abord la fenêtre ouverte
// (commentaires, menu, stories…) au lieu de quitter l'écran. Le routeur de l'application est
// chargé dans un faux navigateur dont l'historique se comporte comme le vrai (retours asynchrones).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ORIGIN = 'https://aurum.test';
const entries = [{ url: `${ORIGIN}/`, state: null }];
let index = 0;
const rendered = [];
let router;

const here = () => new URL(entries[index].url);
globalThis.location = {
  get href() {
    return here().href;
  },
  get origin() {
    return here().origin;
  },
  get pathname() {
    return here().pathname;
  },
  get search() {
    return here().search;
  },
  get hash() {
    return here().hash;
  },
};
globalThis.history = {
  get length() {
    return entries.length;
  },
  get state() {
    return entries[index].state;
  },
  pushState(state, _title, url) {
    entries.splice(index + 1);
    entries.push({ url: new URL(url ?? entries[index].url, entries[index].url).href, state: structuredClone(state) });
    index++;
  },
  replaceState(state, _title, url) {
    entries[index] = { url: new URL(url ?? entries[index].url, entries[index].url).href, state: structuredClone(state) };
  },
  go(delta) {
    // Comme dans le navigateur : le déplacement a lieu plus tard, puis « popstate »
    setTimeout(() => {
      const to = Math.max(0, Math.min(entries.length - 1, index + delta));
      if (to === index) return;
      index = to;
      onPop();
    }, 3);
  },
  back() {
    this.go(-1);
  },
};
const events = new EventTarget();
globalThis.addEventListener = events.addEventListener.bind(events);
globalThis.dispatchEvent = events.dispatchEvent.bind(events);

// Ce que fait app.js sur « popstate »
function onPop() {
  if (router.popLayer()) return;
  rendered.push(`pop ${location.pathname}`);
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const urls = () => entries.map((e) => new URL(e.url).pathname + (e.state?.layer ? ' (fenêtre)' : ''));

// Fenêtre factice : se ferme comme une vraie (prévient le routeur), ou refuse (envoi en cours)
function openWindow(name, { busy = false } = {}) {
  const w = { name, open: true, busy: () => busy };
  const leave = router.openLayer(() => w.close());
  w.close = () => {
    if (!w.open || w.busy()) return;
    w.open = false;
    leave();
  };
  w.setBusy = (v) => (busy = v);
  return w;
}

async function reset(start = '/') {
  router.closeLayers();
  await settle();
  entries.splice(0, entries.length, { url: ORIGIN + start, state: null });
  index = 0;
  rendered.length = 0;
}

test.before(async () => {
  // Le routeur est un module du navigateur : copié en .mjs pour être chargé tel quel
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibz-router-'));
  const file = path.join(dir, 'router.mjs');
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', 'router.js'), file);
  router = await import(pathToFileURL(file).href);
  router.setRenderer((opts) => rendered.push(`${opts.same ? 'same' : 'render'} ${location.pathname}`));
});

test('retour avec une fenêtre ouverte : la fenêtre se ferme, l’écran reste', async () => {
  await reset('/');
  router.navigate('/explorer');
  rendered.length = 0;
  const w = openWindow('commentaires');
  assert.deepEqual(urls(), ['/', '/explorer', '/explorer (fenêtre)']);
  history.back();
  await settle();
  assert.equal(w.open, false);
  assert.deepEqual(rendered, []);
  assert.equal(location.pathname, '/explorer');
  assert.equal(index, 1);
  // Retour suivant : l'écran d'avant, comme d'habitude
  history.back();
  await settle();
  assert.deepEqual(rendered, ['pop /']);
});

test('fenêtre fermée par sa croix : son entrée d’historique part aussi (pas de retour « dans le vide »)', async () => {
  await reset('/');
  router.navigate('/explorer');
  rendered.length = 0;
  const w = openWindow('partage');
  w.close();
  await settle();
  assert.deepEqual(urls().slice(0, index + 1), ['/', '/explorer']);
  assert.deepEqual(rendered, []);
  history.back();
  await settle();
  assert.deepEqual(rendered, ['pop /']);
});

test('fenêtre fermée puis navigation dans la foulée : la nouvelle page remplace l’entrée de la fenêtre', async () => {
  await reset('/');
  const w = openWindow('menu');
  w.close();
  router.navigate('/@alice');
  await settle();
  assert.deepEqual(urls(), ['/', '/@alice']);
  assert.deepEqual(rendered, ['render /@alice']);
  history.back();
  await settle();
  assert.deepEqual(rendered, ['render /@alice', 'pop /']);
});

test('navigation demandée pendant le retrait de l’entrée : elle part juste après', async () => {
  await reset('/');
  const w = openWindow('stories');
  w.close();
  await Promise.resolve(); // le retrait a commencé
  router.navigate('/live');
  assert.deepEqual(rendered, []);
  await settle();
  assert.deepEqual(urls(), ['/', '/live']);
  assert.deepEqual(rendered, ['render /live']);
});

test('navigation avec une fenêtre ouverte : un seul retour ramène à l’écran d’avant', async () => {
  await reset('/');
  openWindow('commentaires');
  router.navigate('/@bob');
  router.closeLayers(); // ce que fait le rendu de la nouvelle page
  await settle();
  assert.deepEqual(urls(), ['/', '/@bob']);
  history.back();
  await settle();
  assert.equal(location.pathname, '/');
});

test('« Abandonner ? » confirmé puis Retour : l’écran d’avant, en un seul geste', async () => {
  await reset('/');
  router.navigate('/creer');
  rendered.length = 0;
  const w = openWindow('confirmation');
  w.close();
  router.goBack('/');
  await settle();
  assert.equal(location.pathname, '/');
  assert.deepEqual(rendered, ['pop /']);
  // Même chose quand le retour est demandé un peu plus tard (après la promesse de la fenêtre)
  router.navigate('/creer');
  rendered.length = 0;
  const w2 = openWindow('confirmation');
  w2.close();
  await Promise.resolve();
  router.goBack('/');
  await settle();
  assert.equal(location.pathname, '/');
  assert.deepEqual(rendered, ['pop /']);
});

test('fenêtres empilées : une seule entrée d’historique, fermées une à une', async () => {
  await reset('/');
  const sheet = openWindow('commentaires');
  const mini = openWindow('options du commentaire');
  assert.deepEqual(urls(), ['/', '/ (fenêtre)']);
  history.back();
  await settle();
  assert.equal(mini.open, false);
  assert.equal(sheet.open, true);
  assert.deepEqual(urls(), ['/', '/ (fenêtre)']);
  history.back();
  await settle();
  assert.equal(sheet.open, false);
  assert.equal(index, 0);
  assert.deepEqual(rendered, []);
});

test('fenêtre qui refuse de se fermer (envoi en cours) : elle reste, le retour suivant la retente', async () => {
  await reset('/');
  const composer = openWindow('nouvelle story', { busy: true });
  history.back();
  await settle();
  assert.equal(composer.open, true);
  assert.equal(history.state?.layer, 1);
  composer.setBusy(false);
  history.back();
  await settle();
  assert.equal(composer.open, false);
  assert.equal(index, 0);
});

test('le navigateur saute l’entrée de la fenêtre (ouverte sans toucher) : l’écran d’avant s’affiche', async () => {
  await reset('/');
  router.navigate('/explorer');
  rendered.length = 0;
  const w = openWindow('célébration');
  history.go(-2); // Chrome ignore l'entrée ajoutée sans geste : deux crans d'un coup
  await settle();
  assert.equal(location.pathname, '/');
  assert.deepEqual(rendered, ['pop /']);
  assert.equal(w.open, false);
  assert.equal(router.layerCount(), 0);
});

test('lien de retour : seules les adresses internes sont suivies', () => {
  for (const ok of ['/', '/explorer', '/@alice/video/3?suite=1', '/reglages#notifications']) assert.equal(router.safePath(ok, null), ok, ok);
  for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'https://evil.example/', 'javascript:alert(1)', '/api/session', '', null, 42]) {
    assert.equal(router.safePath(bad, 'X'), 'X', String(bad));
  }
});

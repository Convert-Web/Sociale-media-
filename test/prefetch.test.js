'use strict';
// Écrans prêts d'avance. Côté serveur : une conversation lue d'avance (« peek ») n'est ni marquée
// comme lue ni privée de ses félicitations ; son ouverture (« open ») fait les deux. Côté
// application : les réponses gardées (js/api.js) et ce qu'une action fait oublier
// (js/prefetch.js), chargés dans un faux navigateur.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startServer, signup, parisAt } = require('./helpers');

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------
let srv;
let base;
before(async () => {
  srv = await startServer();
  base = srv.base;
});
after(async () => srv.close());

const unread = async (from, to) => (await srv.ctx.db.get('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL', from, to)).n;

test('conversation lue d’avance : rien n’est marqué comme lu, les félicitations attendent l’ouverture', async () => {
  const a = await signup(base, 'pf_ana');
  const b = await signup(base, 'pf_ben');
  // Hier, chacun a écrit ; aujourd'hui aussi : la flamme s'allume (félicitations à montrer à Ana)
  const put = (from, to, t) => srv.ctx.db.run('INSERT INTO messages (sender_id, recipient_id, body, created_at, read_at) VALUES (?, ?, ?, ?, ?)', from, to, 'hier', t, t);
  await put(a.user.id, b.user.id, parisAt(1, 10));
  await put(b.user.id, a.user.id, parisAt(1, 11));
  await a.post('/api/conversations/pf_ben', { body: 'Salut !' });
  await b.post('/api/conversations/pf_ana', { body: 'Coucou !' });
  assert.equal(await unread(b.user.id, a.user.id), 1);

  // Lecture d'avance (deux fois) : le message reste « non lu », pas de « Vu » pour Ben, pas de fête
  for (let i = 0; i < 2; i++) {
    const peek = await a.get('/api/conversations/pf_ben?peek=1');
    assert.equal(peek.status, 200);
    assert.equal(peek.data.messages.length, 4);
    assert.equal(peek.data.streak.flames, 2, 'la flamme est montrée');
    assert.equal(peek.data.celebration, null, 'les félicitations ne sont pas consommées');
  }
  assert.equal(await unread(b.user.id, a.user.id), 1, 'toujours non lu');
  const benView = await b.get('/api/conversations/pf_ana?peek=1');
  const coucou = benView.data.messages.find((m) => m.body === 'Coucou !');
  assert.ok(benView.data.seenUpTo < coucou.id, 'pas de « Vu » sous le message de Ben');

  // Relecture régulière sans nouveau message : pas de flamme (inchangé)
  const lastId = (await a.get('/api/conversations/pf_ben?peek=1')).data.messages.at(-1).id;
  const quiet = await a.get(`/api/conversations/pf_ben?after=${lastId}&since=${Date.now()}&peek=1`);
  assert.equal(quiet.data.streak, undefined);

  // Ouverture de la conversation affichée d'avance : lu, flamme et félicitations (une fois)
  const open = await a.get(`/api/conversations/pf_ben?after=${lastId}&since=${Date.now()}&open=1`);
  assert.equal(open.status, 200);
  assert.deepEqual(open.data.messages, []);
  assert.equal(open.data.streak.flames, 2);
  assert.equal(open.data.celebration.kind, 'lit');
  assert.equal(await unread(b.user.id, a.user.id), 0, 'marqué comme lu à l’ouverture');
  const again = await a.get(`/api/conversations/pf_ben?after=${lastId}&since=${Date.now()}&open=1`);
  assert.equal(again.data.celebration, null, 'félicitations montrées une seule fois');
  // Ben voit maintenant « Vu » sous son message
  const seen = await b.get('/api/conversations/pf_ana');
  assert.equal(seen.data.seenUpTo, seen.data.messages.find((m) => m.body === 'Coucou !').id);
});

test('lecture d’avance : réservée aux deux personnes, comme la conversation', async () => {
  const c = await signup(base, 'pf_cat');
  const r = await fetch(`${base}/api/conversations/pf_cat?peek=1`, { headers: { 'x-vibz': '1' } });
  assert.equal(r.status, 401);
  assert.equal((await c.get('/api/conversations/pf_personne?peek=1')).status, 404);
});

// ---------------------------------------------------------------------------
// Application (faux navigateur)
// ---------------------------------------------------------------------------
const calls = [];
let reply = (url) => ({ url });
let hold = null; // retient les réponses du faux serveur (requêtes en cours)
let holdNext = null; // retient seulement la prochaine requête
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  // Le serveur de test (plus haut) reste joignable par sa vraie adresse
  if (/^https?:/.test(String(url))) return realFetch(url, opts);
  calls.push({ url, method: opts.method || 'GET', priority: opts.priority });
  const wait = holdNext || hold;
  holdNext = null;
  if (wait) await wait;
  const body = JSON.stringify(reply(url, opts));
  return { ok: true, status: 200, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) }, json: async () => JSON.parse(body) };
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.document = { hidden: false, addEventListener: () => {} };

let A; // js/api.js
let P; // js/prefetch.js
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibz-prefetch-'));
  fs.mkdirSync(path.join(dir, 'components'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const f of ['api.js', 'prefetch.js']) fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', f), path.join(dir, f));
  // Le reste de l'application réduit au minimum
  fs.writeFileSync(path.join(dir, 'store.js'), 'export const store = { user: null, counters: {}, on: () => () => {} };\n');
  fs.writeFileSync(path.join(dir, 'warm.js'), 'export const warmImages = () => {};\n');
  fs.writeFileSync(path.join(dir, 'components', 'video.js'), 'export const warmStart = () => {};\n');
  P = await import(pathToFileURL(path.join(dir, 'prefetch.js')).href);
  A = await import(pathToFileURL(path.join(dir, 'api.js')).href);
});

const asked = (key) => calls.filter((c) => c.method === 'GET' && A.keyOf(c.url.split('?peek')[0]) === key).length;
function reset() {
  A.forget();
  A.newScreen();
  calls.length = 0;
  reply = (url) => ({ url });
  shift = 0;
}

test('une adresse que l’on ne garde pas repart toujours au serveur', async () => {
  reset();
  await A.api.get('/api/me/settings');
  A.newScreen();
  await A.api.get('/api/me/settings');
  assert.equal(asked('/api/me/settings'), 2);
});

test('écran ouvert : la réponse gardée sert une fois, ce que l’écran redemande repart au serveur', async () => {
  reset();
  let n = 0;
  reply = () => ({ posts: [{ id: 1 }], n: ++n });
  const first = await A.api.get('/api/discover?');
  A.newScreen();
  const kept = await A.api.get('/api/discover');
  assert.equal(asked('/api/discover'), 1, '« ? » final : même adresse, servie de mémoire');
  assert.deepEqual(kept, first);
  kept.posts.push({ id: 2 }); // l'écran modifie sa copie
  const poll = await A.api.get('/api/discover');
  assert.equal(asked('/api/discover'), 2, 'relecture dans le même écran : le serveur');
  assert.equal(poll.n, 2);
  A.newScreen();
  const next = await A.api.get('/api/discover');
  assert.equal(asked('/api/discover'), 2);
  assert.equal(next.n, 2, 'la réponse la plus récente');
  assert.equal(next.posts.length, 1, 'copie : l’original n’a pas bougé');
  // Trop vieille (au-delà de 4 minutes) : le serveur
  shift = 5 * 60 * 1000;
  A.newScreen();
  await A.api.get('/api/discover');
  assert.equal(asked('/api/discover'), 3);
});

test('lecture d’avance en route : l’écran qui s’ouvre l’attend au lieu de la redemander', async () => {
  reset();
  let n = 0;
  reply = () => ({ n: ++n });
  let release;
  holdNext = new Promise((r) => (release = r));
  const early = A.preload('/api/live');
  const screen = A.api.get('/api/live');
  release();
  assert.deepEqual(await screen, await early);
  assert.equal(asked('/api/live'), 1);
  assert.equal(calls[0].priority, undefined, 'quelques Ko : priorité normale');
  // « again » : relue seulement au-delà de cet âge
  await A.preload('/api/live', { again: 60 * 1000 });
  assert.equal(asked('/api/live'), 1);
  shift += 61 * 1000;
  await A.preload('/api/live', { again: 60 * 1000 });
  assert.equal(asked('/api/live'), 2);
});

test('réponse arrivée après un oubli (autre compte, action) : servie mais pas gardée', async () => {
  reset();
  let release;
  hold = new Promise((r) => (release = r));
  const p = A.preload('/api/stories');
  A.forget();
  release();
  hold = null;
  assert.deepEqual(await p, { url: '/api/stories' });
  assert.equal(A.keptData('/api/stories'), null);
});

test('onglet touché à nouveau : ce que l’écran a lu de mémoire est oublié', async () => {
  reset();
  await A.preload('/api/notifications');
  await A.preload('/api/conversations');
  A.newScreen();
  await A.api.get('/api/notifications');
  A.forgetServed();
  assert.equal(A.keptData('/api/notifications'), null);
  assert.ok(A.keptData('/api/conversations'), 'les autres écrans restent prêts');
});

test('une action fait oublier ce qu’elle rend périmé, et seulement cela', async () => {
  reset();
  reply = (url) => (url === '/api/discover' ? { posts: [{ id: 5 }, { id: 6 }] } : url === '/api/feed/friends' ? { posts: [{ id: 6 }] } : { url });
  const fill = async () => {
    for (const u of ['/api/discover', '/api/feed/friends', '/api/conversations', '/api/notifications', '/api/stories']) await A.preload(u);
  };
  await fill();
  // Vue, durée regardée, cœur sur un commentaire : rien
  await A.api.post('/api/posts/6/view');
  await A.api.post('/api/comments/3/like');
  for (const u of ['/api/discover', '/api/feed/friends', '/api/conversations', '/api/notifications', '/api/stories']) assert.ok(A.keptData(u), u);
  // J'aime : les pages qui montrent cette publication
  await A.api.post('/api/posts/5/like');
  assert.equal(A.keptData('/api/discover'), null);
  assert.ok(A.keptData('/api/feed/friends'));
  // Message envoyé : les conversations seulement
  await A.api.post('/api/conversations/bob', { body: 'Salut' });
  assert.equal(A.keptData('/api/conversations'), null);
  assert.ok(A.keptData('/api/notifications'));
  // Notifications lues
  await A.api.post('/api/notifications/read');
  assert.equal(A.keptData('/api/notifications'), null);
  assert.ok(A.keptData('/api/stories'));
  // Story vue
  await A.api.post('/api/stories/4/view');
  assert.equal(A.keptData('/api/stories'), null);
  // Abonnement (ou toute autre action) : tout est oublié
  await fill();
  await A.api.post('/api/users/bob/follow');
  for (const u of ['/api/discover', '/api/feed/friends', '/api/conversations', '/api/notifications', '/api/stories']) assert.equal(A.keptData(u), null, u);
});

test('conversation lue d’avance : retrouvée par son nom, jamais l’adresse « peek »', async () => {
  reset();
  reply = () => ({ user: { username: 'bob' }, messages: [{ id: 1, body: 'Salut' }] });
  await A.preload('/api/conversations/bob?peek=1', { key: '/api/conversations/bob', ttl: 2 * 60 * 1000 });
  assert.equal(P.keptThread('bob').messages[0].body, 'Salut');
  assert.equal(A.keptData('/api/conversations/bob?peek=1'), null);
  shift = 3 * 60 * 1000;
  assert.equal(P.keptThread('bob'), null, 'trop vieille');
});

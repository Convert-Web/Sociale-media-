'use strict';
// Correctifs du scan complet : entrées mal formées refusées sans erreur 500, tâche planifiée
// protégée et rappels de flamme jamais avant 19 h, photos jamais publiées effacées, sons des comptes
// suspendus ou bloqués retirés, compteurs (vues, temps regardé, partages) impossibles à gonfler.
const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup, client, publishVideo, parisAt } = require('./helpers');
const V = require('../src/videos');
const R = require('../src/recap');

let srv;
let base;
let admin;
const pushes = [];
before(async () => {
  srv = await startServer({ cronSecret: '' }, { pushSender: async (sub, body) => pushes.push({ endpoint: sub.endpoint, ...JSON.parse(body) }) });
  base = srv.base;
  admin = await signup(base, 'sc_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
function sendPhoto(c) {
  const fd = new FormData();
  fd.append('image', new Blob([PNG], { type: 'image/png' }), 'photo.png');
  return c.post('/api/media', fd);
}
const idOf = (url) => url.split('/').pop().split('.')[0];

test('entrées mal formées : curseur de l’Actu et vidéo d’un message refusés proprement', async () => {
  for (const b of ['abc', '-5', '1e999', '0', '']) {
    const r = await client(base).get(`/api/actu?before=${encodeURIComponent(b)}`);
    assert.equal(r.status, 200, `before=${b}`);
    assert.ok(Array.isArray(r.data.items));
  }
  const a = await signup(base, 'sc_msg_a');
  await signup(base, 'sc_msg_b');
  const b = client(base);
  await b.post('/api/auth/login', { login: 'sc_msg_b', password: 'motdepasse1' });
  await a.post('/api/users/sc_msg_b/follow');
  await b.post('/api/users/sc_msg_a/follow');
  for (const videoId of [12345, { id: 'x' }, ['a'], true, 'inconnue']) {
    const r = await a.post('/api/conversations/sc_msg_b', { videoId });
    assert.equal(r.status, 400, JSON.stringify(videoId));
    assert.match(r.data.error, /vidéo/);
  }
  assert.equal((await a.post('/api/conversations/sc_msg_b', { body: 'Coucou' })).status, 201);
});

test('tâche planifiée sans clé : un passage toutes les 5 minutes ; rappels de flamme jamais avant 19 h', async () => {
  const a = await signup(base, 'sc_alex', { displayName: 'Alex' });
  const b = await signup(base, 'sc_bea', { displayName: 'Bea' });
  const { db } = srv.ctx;
  const put = (from, to, t) => db.run('INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)', from, to, 'coucou', t);
  // Trois jours écrits à deux, puis Alex écrit ce matin : Bea doit répondre avant minuit
  for (const d of [3, 2, 1]) {
    await put(a.user.id, b.user.id, parisAt(d, 10));
    await put(b.user.id, a.user.id, parisAt(d, 11));
  }
  await put(a.user.id, b.user.id, parisAt(0, 9));
  await db.run('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)', b.user.id, 'https://push.exemple/sc-bea', 'k', 'a', Date.now());
  const afternoon = parisAt(0, 16);
  const evening = parisAt(0, 19, 30);
  const flameFor = () => pushes.filter((p) => p.endpoint === 'https://push.exemple/sc-bea' && /s’éteint ce soir/.test(p.title));
  mock.timers.enable({ apis: ['Date'], now: afternoon });
  try {
    const first = await client(base).get('/api/cron/subject');
    assert.equal(first.status, 200);
    assert.ok(first.data.subject, JSON.stringify(first.data));
    assert.equal(first.data.flames, 0, 'pas de rappel à 16 h');
    assert.deepEqual((await client(base).get('/api/cron/subject')).data, { skipped: true }, 'deuxième appel aussitôt : ignoré');
    assert.equal(flameFor().length, 0);
    mock.timers.setTime(evening);
    const night = await client(base).get('/api/cron/subject');
    assert.equal(night.data.flames, 1, JSON.stringify(night.data));
    assert.equal(flameFor().length, 1);
  } finally {
    mock.timers.reset();
  }
});

test('photos jamais publiées : effacées par le ménage après 24 h et avec le compte', async () => {
  const { db } = srv.ctx;
  const a = await signup(base, 'sc_photo');
  const stale = idOf((await sendPhoto(a)).data.url);
  const fresh = idOf((await sendPhoto(a)).data.url);
  const usedUrl = (await sendPhoto(a)).data.url;
  assert.equal((await a.post('/api/posts', { images: [usedUrl] })).status, 201);
  const used = idOf(usedUrl);
  const old = Date.now() - 25 * 3600e3;
  await db.run('UPDATE media SET created_at = ? WHERE id IN (?, ?)', old, stale, used);
  // Envoi d'une version précédente (sans « pending ») : propriétaire noté, jamais publié
  const legacy = 'f'.repeat(32);
  await db.run('INSERT INTO media (id, mime, data, size, created_at, owner_id) VALUES (?, ?, ?, ?, ?, ?)', legacy, 'image/png', PNG, PNG.length, old, a.user.id);
  await V.cleanup(srv.ctx);
  const left = (await db.all('SELECT id FROM media WHERE id IN (?, ?, ?, ?)', stale, fresh, used, legacy)).map((r) => r.id).sort();
  assert.deepEqual(left, [fresh, used].sort(), 'la photo publiée et la récente restent');
  assert.equal((await fetch(base + usedUrl)).status, 200);

  const b = await signup(base, 'sc_photo2');
  const mine = idOf((await sendPhoto(b)).data.url);
  await db.run('UPDATE media SET pending = 0 WHERE id = ?', mine); // envoyée par une version précédente
  assert.equal((await b.del('/api/me', { password: 'motdepasse1' })).status, 200);
  assert.ok(!(await db.get('SELECT id FROM media WHERE id = ?', mine)), 'partie avec le compte');
});

test('sons : un compte suspendu ou bloqué disparaît de la bibliothèque, de la recherche et de sa page', async () => {
  const z = await signup(base, 'sc_zorglub', { displayName: 'Zorglub' });
  const viewer = await signup(base, 'sc_auditeur');
  const p = await publishVideo(base, z, 'Mon son #musique');
  const sid = p.sound.id;
  const seen = async (c) => ({
    library: (await c.get('/api/sounds')).data.sounds.some((s) => s.id === sid),
    search: ((await c.get('/api/search?type=sounds&q=Zorglub')).data.sounds || []).some((s) => s.id === sid),
    page: (await c.get(`/api/sounds/${sid}`)).status,
  });
  const visible = { library: true, search: true, page: 200 };
  const hidden = { library: false, search: false, page: 404 };
  assert.deepEqual(await seen(client(base)), visible);
  assert.deepEqual(await seen(viewer), visible);
  // Blocage, dans un sens puis dans l'autre : caché pour ces deux comptes seulement
  await viewer.post('/api/users/sc_zorglub/block');
  assert.deepEqual(await seen(viewer), hidden);
  assert.deepEqual(await seen(client(base)), visible);
  await viewer.del('/api/users/sc_zorglub/block');
  await z.post('/api/users/sc_auditeur/block');
  assert.deepEqual(await seen(viewer), hidden);
  await z.del('/api/users/sc_auditeur/block');
  assert.deepEqual(await seen(viewer), visible);
  // Compte suspendu : caché pour tout le monde
  assert.equal((await admin.post(`/api/admin/users/${z.user.id}/ban`)).status, 200);
  assert.deepEqual(await seen(client(base)), hidden);
  assert.deepEqual(await seen(viewer), hidden);
});

test('compteurs : une vue toutes les 30 s par personne, temps regardé plafonné, un partage par personne', async () => {
  const { db } = srv.ctx;
  const author = await signup(base, 'sc_auteur');
  const m = await signup(base, 'sc_membre');
  const p = await publishVideo(base, author, 'Compteurs');
  const view = async (c) => (await c.post(`/api/posts/${p.id}/view`)).data.views;
  assert.equal(await view(m), 1);
  assert.equal(await view(m), 1, 'relecture dans les 30 s : pas comptée');
  await db.run('UPDATE video_views SET last_play_at = last_play_at - 31000 WHERE post_id = ? AND user_id = ?', p.id, m.user.id);
  assert.equal(await view(m), 2, 'relecture après 30 s : comptée');
  assert.equal(await view(client(base)), 3);
  assert.equal(await view(client(base)), 3, 'même adresse sans compte : une fois toutes les 30 s');

  // Temps regardé : jamais plus que le temps écoulé depuis la lecture ou le dernier relevé
  const row = (u) => db.get('SELECT plays, watch_ms FROM video_views WHERE post_id = ? AND user_id = ?', p.id, u.user.id);
  await m.post(`/api/posts/${p.id}/watch`, { ms: 600000, ratio: 1, loops: 20 });
  let r = await row(m);
  assert.ok(r.watch_ms < 2000, `aussitôt après la lecture : ${r.watch_ms} ms`);
  assert.equal(r.plays, 2, 'les boucles ne s’ajoutent pas aux lectures (déjà comptées par /view)');
  await db.run('UPDATE video_views SET last_play_at = ?, last_watch_at = NULL WHERE post_id = ? AND user_id = ?', Date.now() - 10000, p.id, m.user.id);
  await m.post(`/api/posts/${p.id}/watch`, { ms: 600000, ratio: 1 });
  await m.post(`/api/posts/${p.id}/watch`, { ms: 600000, ratio: 1 });
  r = await row(m);
  assert.ok(r.watch_ms >= 10000 && r.watch_ms < 13000, `dix secondes regardées : ${r.watch_ms} ms`);

  // Sans lecture : une minute au plus, une seule fois, et ce n'est pas une vue
  const k = await signup(base, 'sc_presse');
  for (let i = 0; i < 3; i++) await k.post(`/api/posts/${p.id}/watch`, { ms: 600000, ratio: 1, loops: 20 });
  r = await row(k);
  assert.equal(r.plays, 0);
  assert.ok(r.watch_ms >= 60000 && r.watch_ms < 63000, `sans lecture : ${r.watch_ms} ms`);
  const total = async () => (await db.get('SELECT (SELECT COALESCE(SUM(plays), 0) FROM video_views WHERE post_id = ?) + guest_views AS n FROM posts WHERE id = ?', p.id, p.id)).n;
  assert.equal(await total(), 3, 'un passage sans lecture n’ajoute pas de vue');
  const year = R.parisYear();
  assert.equal((await k.get(`/api/recap?year=${year}`)).data.recap.viewer.videos, 0, 'ni une vidéo regardée dans le récap');
  assert.equal((await m.get(`/api/recap?year=${year}`)).data.recap.viewer.videos, 1);

  // Sans compte : même plafond, d'après les passages de la même adresse
  const watched = async () => (await db.get('SELECT COALESCE(SUM(watch_ms), 0) AS n FROM view_days WHERE post_id = ?', p.id)).n;
  const start = await watched();
  for (let i = 0; i < 5; i++) await client(base).post(`/api/posts/${p.id}/watch`, { ms: 600000, ratio: 1 });
  assert.ok((await watched()) - start < 5000, `invité : ${(await watched()) - start} ms`);
  // Son propre temps de visionnage ne compte pas
  await author.post(`/api/posts/${p.id}/watch`, { ms: 5000, ratio: 1 });
  assert.ok(!(await row(author)));

  // Partages : un par personne ; sans compte, un par adresse toutes les 10 minutes
  const share = async (c) => (await c.post(`/api/posts/${p.id}/share`, { channel: 'copy' })).data.shareCount;
  assert.equal(await share(m), 1);
  assert.equal(await share(m), 1, 'deuxième partage de la même personne : pas compté');
  assert.equal(await share(k), 2);
  assert.equal(await share(client(base)), 3);
  assert.equal(await share(client(base)), 3);
  // Ménage : partages retirés avec le compte, puis avec la publication
  const shares = async (col, v) => (await db.get(`SELECT COUNT(*) AS n FROM post_shares WHERE ${col} = ?`, v)).n;
  assert.equal(await shares('user_id', k.user.id), 1);
  assert.equal((await k.del('/api/me', { password: 'motdepasse1' })).status, 200);
  assert.equal(await shares('user_id', k.user.id), 0);
  assert.equal((await author.del(`/api/posts/${p.id}`)).status, 200);
  assert.equal(await shares('post_id', p.id), 0);
});

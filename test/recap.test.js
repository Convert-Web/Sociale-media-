'use strict';
// Récap de l'année : bornes de l'année à Paris, chiffres du spectateur, du créateur et des messages,
// comptes bloqués écartés, années permises, image 1080 × 1920 réservée au compte.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { loadImage } = require('@napi-rs/canvas');
const { startServer, signup, client, publishVideo } = require('./helpers');
const R = require('../src/recap');

let srv;
let base;
before(async () => {
  srv = await startServer();
  base = srv.base;
  await signup(base, 'rc_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

const YEAR = R.parisYear();

test('récap : année montrée, bornes de Paris et heure d’été', () => {
  // Janvier : l'année qui vient de finir ; le reste du temps : l'année en cours
  assert.equal(R.recapYear(Date.UTC(2027, 0, 15, 12)), 2026);
  assert.equal(R.recapYear(Date.UTC(2026, 11, 3, 12)), 2026);
  assert.equal(R.recapYear(Date.UTC(2027, 1, 1, 12)), 2027);
  // 31 décembre 23 h 30 UTC = déjà le 1er janvier à Paris
  assert.equal(R.parisYear(Date.UTC(2026, 11, 31, 23, 30)), 2027);
  assert.equal(R.recapSeason(Date.UTC(2026, 11, 3)), true);
  assert.equal(R.recapSeason(Date.UTC(2027, 0, 20)), true);
  assert.equal(R.recapSeason(Date.UTC(2026, 5, 1)), false);
  assert.equal(new Date(R.yearStart(2026)).toISOString(), '2025-12-31T23:00:00.000Z');
  assert.equal(new Date(R.lastSunday(2026, 2)).toISOString(), '2026-03-29T01:00:00.000Z');
  assert.equal(new Date(R.lastSunday(2026, 9)).toISOString(), '2026-10-25T01:00:00.000Z');
  assert.equal(R.fr(1234567), '1 234 567');
});

test('récap : ce qu’on a regardé, publié, reçu et échangé dans l’année', async () => {
  const ana = await signup(base, 'rc_ana', { displayName: 'Ana' });
  const ben = await signup(base, 'rc_ben', { displayName: 'Ben' });
  const cat = await signup(base, 'rc_cat');
  const v1 = await publishVideo(base, ben, 'Pas de danse #danse');
  const v2 = await publishVideo(base, ben, 'Recette du soir #cuisine #danse');
  const v3 = await publishVideo(base, cat, 'Coucher de soleil #voyage');
  for (const p of [v1, v2, v3]) assert.equal((await ana.post(`/api/posts/${p.id}/view`)).status, 200);
  // Temps regardé : deux minutes et demie chez Ben, trente secondes chez Cat
  await srv.ctx.db.run('UPDATE video_views SET watch_ms = 75000 WHERE user_id = ? AND post_id IN (?, ?)', ana.user.id, v1.id, v2.id);
  await srv.ctx.db.run('UPDATE video_views SET watch_ms = 30000 WHERE user_id = ? AND post_id = ?', ana.user.id, v3.id);
  // Vue d'une année précédente : pas comptée
  const old = await publishVideo(base, cat, 'Archive #voyage');
  await ana.post(`/api/posts/${old.id}/view`);
  await srv.ctx.db.run('UPDATE video_views SET created_at = ? WHERE user_id = ? AND post_id = ?', R.yearStart(YEAR) - 1000, ana.user.id, old.id);

  await ana.post(`/api/posts/${v1.id}/like`);
  await ana.post(`/api/posts/${v2.id}/like`);
  await ana.post(`/api/posts/${v1.id}/comments`, { body: 'Trop fort' });
  await ana.post('/api/users/rc_ben/follow');
  await ben.post('/api/users/rc_ana/follow');
  await ana.post('/api/conversations/rc_ben', { body: 'Salut !' });
  await ana.post('/api/conversations/rc_ben', { body: 'Tu viens ce soir ?' });
  await ben.post('/api/conversations/rc_ana', { body: 'Oui' });
  const gone = (await ana.post('/api/conversations/rc_ben', { body: 'Oups' })).data.message;
  await ana.del(`/api/messages/${gone.id}`);

  let r = await ana.get(`/api/recap?year=${YEAR}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  const a = r.data.recap;
  assert.equal(a.year, YEAR);
  assert.equal(a.viewer.videos, 3, 'la vue de l’année précédente ne compte pas');
  assert.equal(a.viewer.minutes, 3);
  assert.equal(a.viewer.days, 1);
  assert.equal(a.viewer.likes, 2);
  assert.equal(a.viewer.comments, 1);
  assert.deepEqual(a.viewer.creators.map((c) => c.username), ['rc_ben', 'rc_cat']);
  assert.equal(a.viewer.creators[0].videos, 2);
  assert.equal(a.viewer.tags[0], 'danse');
  assert.equal(a.social.messages, 2, 'le message retiré ne compte pas');
  assert.equal(a.social.friend.user.username, 'rc_ben');
  assert.equal(a.social.friend.messages, 3);
  assert.equal(a.creator.posts, 0);
  assert.equal(a.persona.key, 'recrue');
  assert.equal(a.user.username, 'rc_ana');

  // Côté Ben : ses publications, ce qu'il a reçu des autres, sa vidéo la plus aimée
  r = await ben.get(`/api/recap?year=${YEAR}`);
  const b = r.data.recap;
  assert.equal(b.creator.posts, 2);
  assert.equal(b.creator.videos, 2);
  assert.ok(b.creator.views >= 2);
  assert.equal(b.creator.likes, 2);
  assert.equal(b.creator.comments, 1);
  assert.equal(b.creator.followers, 1);
  assert.equal(b.creator.top.id, v1.id, 'la vidéo commentée et aimée passe devant');
  assert.equal(b.creator.top.url, `/@rc_ben/video/${v1.id}`);
  assert.equal(b.social.messages, 1);

  // Blocage : le compte disparaît du récap
  await ana.post('/api/users/rc_ben/block');
  r = await ana.get(`/api/recap?year=${YEAR}`);
  assert.deepEqual(r.data.recap.viewer.creators.map((c) => c.username), ['rc_cat']);
  assert.equal(r.data.recap.social.friend, null);
  await ana.del('/api/users/rc_ben/block');
});

test('récap : années permises, réservé au compte connecté', async () => {
  const eve = await signup(base, 'rc_eve');
  assert.equal((await client(base).get('/api/recap')).status, 401);
  assert.equal((await client(base).get('/api/recap/image')).status, 401);
  for (const y of ['2023', 'abc', String(YEAR + 1), '0']) {
    assert.equal((await eve.get(`/api/recap?year=${y}`)).status, 404, y);
  }
  // Avant l'inscription : pas de récap
  assert.equal((await eve.get(`/api/recap?year=${YEAR - 1}`)).status, 404);
  assert.equal((await eve.get('/api/recap')).data.recap.year, R.recapYear());
  // Compte créé l'an dernier : récap de l'an dernier (terminé), et cette année sans activité
  await srv.ctx.db.run('UPDATE users SET created_at = ? WHERE id = ?', R.yearStart(YEAR) - 86400e3, eve.user.id);
  let r = await eve.get(`/api/recap?year=${YEAR - 1}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.recap.finished, true);
  assert.equal(r.data.recap.persona.key, 'recrue');
  r = await eve.get(`/api/recap?year=${YEAR}`);
  assert.equal(r.data.recap.viewer.videos, 0);
  assert.equal(r.data.recap.persona.key, 'libre');
});

test('récap : image 1080 × 1920, sans cache, compte préféré seulement s’il est public', async () => {
  const lia = await signup(base, 'rc_lia', { displayName: 'Lia' });
  const max = await signup(base, 'rc_max');
  const p = await publishVideo(base, max, 'Bonjour #matin');
  await lia.post(`/api/posts/${p.id}/view`);
  const res = await fetch(`${base}/api/recap/image?year=${YEAR}`, { headers: { cookie: lia.cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...buf.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const img = await loadImage(buf);
  assert.equal(img.width, 1080);
  assert.equal(img.height, 1920);

  // Tuiles : les chiffres non nuls d'abord, six en tout, singulier jusqu'à 1
  const { recapTiles } = require('../src/cards');
  const { recap } = (await lia.get(`/api/recap?year=${YEAR}`)).data;
  const tiles = recapTiles(recap);
  assert.equal(tiles.length, 6);
  assert.deepEqual(tiles[0], [1, 'vidéo regardée']);
  assert.deepEqual(tiles[1], [1, 'jour actif']);
  assert.deepEqual(tiles[2], [0, 'minute de visionnage']);
});

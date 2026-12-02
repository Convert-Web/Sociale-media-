'use strict';
// Vidéos envoyées en message privé : envoi, lecture réservée aux deux personnes (jamais publique,
// jamais gardée par le réseau), signalement ; flamme boostée quand on s'envoie des vidéos.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup, fakeMp4, parisAt } = require('./helpers');
const V = require('../src/videos');

let srv;
let base;
let admin;
before(async () => {
  srv = await startServer();
  base = srv.base;
  admin = await signup(base, 'dmv_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

// Petite image JPEG (signature seulement) : aperçu de la vidéo
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 9)]);

async function upload(c, { size = 3000, poster = true } = {}) {
  const buf = fakeMp4(size);
  const fd = new FormData();
  fd.append('mime', 'video/mp4');
  fd.append('size', String(buf.length));
  fd.append('duration', '6');
  fd.append('width', '720');
  fd.append('height', '1280');
  if (poster) fd.append('poster', new Blob([JPEG], { type: 'image/jpeg' }), 'apercu.jpg');
  const open = await c.post('/api/videos', fd);
  assert.equal(open.status, 201, JSON.stringify(open.data));
  const put = await fetch(`${base}/api/videos/${open.data.id}/chunks/0`, { method: 'PUT', headers: { 'x-vibz': '1', cookie: c.cookie, 'content-type': 'application/octet-stream' }, body: buf });
  assert.ok(put.ok, await put.text());
  const done = await c.post(`/api/videos/${open.data.id}/complete`, {});
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { id: open.data.id, buf };
}
const get = (url, c, headers = {}) => fetch(base + url, { headers: { ...(c ? { cookie: c.cookie } : {}), ...headers } });
async function friends(a, b) {
  await a.post(`/api/users/${b.user.username}/follow`);
  await b.post(`/api/users/${a.user.username}/follow`);
}

test('vidéo en message : envoi, lecture réservée aux deux personnes, aperçu, signalement', async () => {
  const lea = await signup(base, 'dmv_lea', { displayName: 'Léa' });
  const sam = await signup(base, 'dmv_sam', { displayName: 'Sam' });
  const eve = await signup(base, 'dmv_eve');
  await friends(lea, sam);
  const { id, buf } = await upload(lea);
  const sent = await lea.post('/api/conversations/dmv_sam', { videoId: id });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const msg = sent.data.message;
  assert.equal(msg.video.url, `/media/dm/${id}.mp4`);
  assert.equal(msg.video.poster, `/media/dm/${id}.jpg`);
  assert.equal(msg.video.width, 720);
  assert.equal(msg.body, '');
  // Chez Sam : la vidéo dans la conversation, « T'a envoyé une vidéo » dans la liste et la bannière
  const thread = await sam.get('/api/conversations/dmv_lea');
  assert.equal(thread.data.messages.at(-1).video.url, msg.video.url);
  const list = await sam.get('/api/conversations');
  assert.equal(list.data.conversations.find((c) => c.user.username === 'dmv_lea').lastMessage.video, true);
  // Lecture par plages d'octets : l'expéditeur et le destinataire seulement
  for (const who of [lea, sam]) {
    const r = await get(`/media/dm/${id}.mp4`, who, { range: 'bytes=0-99' });
    assert.equal(r.status, 206);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), buf.subarray(0, 100));
    assert.match(r.headers.get('cache-control'), /^private/);
    assert.equal(r.headers.get('cdn-cache-control'), 'no-store');
  }
  assert.equal((await get(`/media/dm/${id}.mp4`, eve, { range: 'bytes=0-99' })).status, 404);
  assert.equal((await get(`/media/dm/${id}.mp4`, null, { range: 'bytes=0-99' })).status, 404);
  assert.equal((await get(`/media/dm/${id}.mp4`, admin, { range: 'bytes=0-99' })).status, 404); // pas sans signalement
  // Jamais par les adresses publiques des vidéos (ni en entier, ni par morceau)
  assert.equal((await get(`/media/v/${id}.mp4`, lea, { range: 'bytes=0-99' })).status, 404);
  assert.equal((await get(`/media/v/${id}/0.bin`, lea)).status, 404);
  // Image d'aperçu : même règle
  const img = await get(`/media/dm/${id}.jpg`, sam);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal((await get(`/media/dm/${id}.jpg`, eve)).status, 404);
  // Une vidéo ne sert qu'une fois, et seulement à celui qui l'a envoyée
  assert.equal((await lea.post('/api/conversations/dmv_sam', { videoId: id })).status, 400);
  const other = await upload(eve);
  assert.equal((await lea.post('/api/conversations/dmv_sam', { videoId: other.id })).status, 400);
  // Le ménage des envois abandonnés garde les vidéos des messages
  await srv.ctx.db.run('UPDATE videos SET created_at = ? WHERE id = ?', Date.now() - 3 * 86400e3, id);
  await V.cleanup(srv.ctx);
  assert.ok(await srv.ctx.db.get('SELECT 1 FROM videos WHERE id = ?', id));
  // Signalée par Sam : l'administration la voit, puis la supprime (vidéo effacée)
  assert.equal((await sam.post('/api/reports', { type: 'message', id: msg.id, reason: 'inappropriate' })).status, 201);
  assert.equal((await get(`/media/dm/${id}.mp4`, admin, { range: 'bytes=0-99' })).status, 206);
  const reports = await admin.get('/api/admin/reports');
  const rep = reports.data.reports.find((r) => r.type === 'message' && r.target?.id === msg.id);
  assert.equal(rep.target.link, `/media/dm/${id}.mp4`);
  assert.equal(rep.target.image, `/media/dm/${id}.jpg`);
  assert.equal((await admin.post(`/api/admin/reports/${rep.id}/resolve`, { action: 'remove' })).status, 200);
  assert.equal(await srv.ctx.db.get('SELECT 1 FROM videos WHERE id = ?', id), undefined);
  assert.equal((await get(`/media/dm/${id}.mp4`, sam, { range: 'bytes=0-99' })).status, 404);
});

test('flamme boostée : un jour où l’on s’envoie des vidéos compte double, plus vite encore en réponse éclair', async () => {
  const a = await signup(base, 'boost_a', { displayName: 'Alex' });
  const b = await signup(base, 'boost_b', { displayName: 'Bea' });
  await friends(a, b);
  const { db } = srv.ctx;
  const id = async (u) => (await db.get('SELECT id FROM users WHERE username = ?', u)).id;
  const ida = await id('boost_a');
  const idb = await id('boost_b');
  const put = (from, to, t, video = null) => db.run('INSERT INTO messages (sender_id, recipient_id, body, video_id, created_at) VALUES (?, ?, ?, ?, ?)', from, to, video ? '' : 'coucou', video, t);
  // Avant-hier : messages écrits ; hier : vidéos dans les deux sens, à 3 h d'écart (jour boosté)
  await put(ida, idb, parisAt(2, 12));
  await put(idb, ida, parisAt(2, 13));
  await put(ida, idb, parisAt(1, 12), 'f'.repeat(32));
  await put(idb, ida, parisAt(1, 15), 'e'.repeat(32));
  let st = (await a.get('/api/conversations/boost_b')).data.streak;
  assert.equal(st.days, 2);
  assert.equal(st.boosts, 1);
  assert.equal(st.flames, 3); // 1 + 2 (jour boosté)
  assert.equal(st.atRisk, true);
  // Aujourd'hui : Alex envoie une vidéo ; Bea voit qu'il faut répondre en vidéo
  const v1 = await upload(a, { poster: false });
  st = (await a.post('/api/conversations/boost_b', { videoId: v1.id })).data.streak;
  assert.equal(st.videoMine, true);
  assert.equal(st.videoThem, false);
  assert.equal(st.boosted, false);
  const seen = (await b.get('/api/conversations/boost_a')).data.streak;
  assert.equal(seen.videoThem, true);
  assert.equal(seen.videoMine, false);
  // Bea répond en vidéo dans l'heure (réponse éclair) : aujourd'hui vaut 3, soit 1 + 2 + 3 = 6 flammes
  assert.ok(seen.quickUntil > Date.now());
  const v2 = await upload(b, { poster: false });
  st = (await b.post('/api/conversations/boost_a', { videoId: v2.id })).data.streak;
  assert.equal(st.boosted, true);
  assert.equal(st.quick, true);
  assert.equal(st.days, 3);
  assert.equal(st.flames, 6);
  assert.equal(st.atRisk, false);
  const listA = await a.get('/api/conversations');
  assert.equal(listA.data.conversations.find((c) => c.user.username === 'boost_b').streak.flames, 6);
  // Un seul jour, mais en vidéo des deux côtés (et dans l'heure) : la flamme s'allume tout de suite
  const c = await signup(base, 'boost_c');
  const d = await signup(base, 'boost_d');
  await friends(c, d);
  await c.post('/api/conversations/boost_d', { videoId: (await upload(c, { poster: false })).id });
  const one = (await d.post('/api/conversations/boost_c', { videoId: (await upload(d, { poster: false })).id })).data.streak;
  assert.equal(one.days, 1);
  assert.equal(one.flames, 3);
  assert.equal(one.boosted, true);
  // Texte seul, un jour : pas encore de flamme
  const e = await signup(base, 'boost_e');
  await friends(c, e);
  await c.post('/api/conversations/boost_e', { body: 'Salut' });
  const text = (await e.post('/api/conversations/boost_c', { body: 'Hello' })).data.streak;
  assert.equal(text, null);
});

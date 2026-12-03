'use strict';
// Messages 2.0 : réactions, réponse à un message précis, retrait pour tout le monde, photos
// réservées aux deux personnes, relecture des changements (« changed ») sans temps réel.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup } = require('./helpers');

let srv;
let base;
let admin;
before(async () => {
  srv = await startServer();
  base = srv.base;
  admin = await signup(base, 'm2_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 3)]);
async function uploadPhoto(c) {
  const fd = new FormData();
  fd.append('image', new Blob([JPEG], { type: 'image/jpeg' }), 'photo.jpg');
  const r = await c.post('/api/media', fd);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.url;
}
const raw = (url, c) => fetch(base + url, { headers: c ? { cookie: c.cookie } : {} });
async function friends(a, b) {
  await a.post(`/api/users/${b.user.username}/follow`);
  await b.post(`/api/users/${a.user.username}/follow`);
}

test('réactions : une par personne, remplacée ou retirée, visibles des deux', async () => {
  const ivy = await signup(base, 'm2_ivy');
  const leo = await signup(base, 'm2_leo');
  const eve = await signup(base, 'm2_eve');
  await friends(ivy, leo);
  const { data } = await ivy.post('/api/conversations/m2_leo', { body: 'On se voit demain ?' });
  const id = data.message.id;
  assert.deepEqual(data.message.reactions, []);

  let r = await leo.post(`/api/messages/${id}/react`, { emoji: '❤️' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.message.reactions, [{ userId: leo.user.id, emoji: '❤️' }]);
  r = await leo.post(`/api/messages/${id}/react`, { emoji: '😂' });
  assert.deepEqual(r.data.message.reactions, [{ userId: leo.user.id, emoji: '😂' }], 'la nouvelle remplace l’ancienne');
  r = await ivy.post(`/api/messages/${id}/react`, { emoji: '👍' });
  assert.equal(r.data.message.reactions.length, 2);
  assert.equal((await leo.post(`/api/messages/${id}/react`, { emoji: '<b>' })).status, 400, 'réaction inconnue');
  assert.equal((await eve.post(`/api/messages/${id}/react`, { emoji: '❤️' })).status, 404, 'hors de la conversation');
  r = await leo.del(`/api/messages/${id}/react`);
  assert.deepEqual(r.data.message.reactions, [{ userId: ivy.user.id, emoji: '👍' }]);

  // Relecture régulière : les messages changés depuis « since » reviennent dans « changed »
  const t0 = (await ivy.get('/api/conversations/m2_leo')).data.now;
  assert.ok(t0 > 0);
  await new Promise((ok) => setTimeout(ok, 5));
  await leo.post(`/api/messages/${id}/react`, { emoji: '🔥' });
  r = await ivy.get(`/api/conversations/m2_leo?after=${id}&since=${t0}`);
  assert.equal(r.data.messages.length, 0);
  assert.equal(r.data.changed.length, 1);
  assert.equal(r.data.changed[0].id, id);
  assert.ok(r.data.changed[0].reactions.some((x) => x.emoji === '🔥'));
});

test('réponse à un message : citation, et seulement dans la même conversation', async () => {
  const ana = await signup(base, 'm2_ana');
  const ben = await signup(base, 'm2_ben');
  const cat = await signup(base, 'm2_cat');
  await friends(ana, ben);
  await friends(ana, cat);
  const first = (await ana.post('/api/conversations/m2_ben', { body: 'Tu as vu le match ?' })).data.message;
  const other = (await ana.post('/api/conversations/m2_cat', { body: 'Salut Cat' })).data.message;
  let r = await ben.post('/api/conversations/m2_ana', { body: 'Oui, incroyable', replyTo: first.id });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual(r.data.message.replyTo, { id: first.id, senderId: ana.user.id, kind: 'text', body: 'Tu as vu le match ?' });
  r = await ben.post('/api/conversations/m2_ana', { body: 'Hop', replyTo: other.id });
  assert.equal(r.status, 400, 'citer un message d’une autre conversation est refusé');
  r = await ben.post('/api/conversations/m2_ana', { body: 'Hop', replyTo: 'abc' });
  assert.equal(r.status, 400);
});

test('retirer pour tout le monde : contenu effacé, citations et non-lus à jour', async () => {
  const eli = await signup(base, 'm2_eli');
  const fay = await signup(base, 'm2_fay');
  await friends(eli, fay);
  const m = (await eli.post('/api/conversations/m2_fay', { body: 'Oups, mauvais message' })).data.message;
  const reply = (await fay.post('/api/conversations/m2_eli', { body: 'Hein ?', replyTo: m.id })).data.message;
  await fay.post(`/api/messages/${m.id}/react`, { emoji: '😮' });
  const t0 = Date.now() - 1;
  assert.equal((await fay.del(`/api/messages/${m.id}`)).status, 403, 'seulement ses propres messages');
  let r = await eli.del(`/api/messages/${m.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.message.deleted, true);
  assert.equal(r.data.message.body, '');
  assert.deepEqual(r.data.message.reactions, []);
  // Chez Fay : « message retiré », la citation de sa réponse aussi
  r = await fay.get('/api/conversations/m2_eli');
  const gone = r.data.messages.find((x) => x.id === m.id);
  assert.equal(gone.deleted, true);
  assert.equal(gone.body, '');
  assert.equal(r.data.messages.find((x) => x.id === reply.id).replyTo.kind, 'deleted');
  r = await fay.get(`/api/conversations/m2_eli?after=${reply.id}&since=${t0}`);
  assert.ok(r.data.changed.some((x) => x.id === m.id && x.deleted));
  // Plus de réaction ni de réponse possible sur un message retiré
  assert.equal((await fay.post(`/api/messages/${m.id}/react`, { emoji: '❤️' })).status, 400);
  assert.equal((await fay.post('/api/conversations/m2_eli', { body: 'x', replyTo: m.id })).status, 400);

  // Non lu retiré : ne compte plus
  const unread = (await eli.post('/api/conversations/m2_fay', { body: 'Message pas encore lu' })).data.message;
  assert.equal((await fay.get('/api/counters')).data.messages, 1);
  await eli.del(`/api/messages/${unread.id}`);
  assert.equal((await fay.get('/api/counters')).data.messages, 0);
  r = await fay.get('/api/conversations');
  assert.equal(r.data.conversations.find((c) => c.user.username === 'm2_eli').lastMessage.deleted, true);
});

test('photos en message : réservées aux deux personnes, jamais publiques, effacées au retrait', async () => {
  const gus = await signup(base, 'm2_gus');
  const hal = await signup(base, 'm2_hal');
  const ida = await signup(base, 'm2_ida');
  await friends(gus, hal);
  const url = await uploadPhoto(gus);
  // La photo d'un autre ne peut pas être envoyée
  assert.equal((await ida.post('/api/conversations/m2_gus', { image: url })).status, 400);
  assert.equal((await gus.post('/api/conversations/m2_hal', { image: '/media/../etc/passwd' })).status, 400);
  let r = await gus.post('/api/conversations/m2_hal', { image: url, ratio: 0.75 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const msg = r.data.message;
  assert.match(msg.image.url, new RegExp(`^/media/dm/m/${msg.id}\\.jpg$`));
  assert.equal(msg.image.ratio, 0.75);
  // Une photo ne se renvoie pas deux fois
  assert.equal((await gus.post('/api/conversations/m2_hal', { image: url })).status, 400);

  // Les deux personnes : oui ; une autre, un invité, l'adresse publique : non
  for (const [c, ok] of [[gus, true], [hal, true], [ida, false], [null, false]]) {
    const res = await raw(msg.image.url, c);
    assert.equal(res.status === 200, ok, `${c?.user?.username || 'invité'} → ${res.status}`);
    if (ok) {
      assert.equal(res.headers.get('cache-control'), 'private, max-age=86400');
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), JPEG);
    }
  }
  assert.equal((await raw(url, gus)).status, 404, 'plus servie par l’adresse publique');
  // Chez Hal : « t'a envoyé une photo » dans la liste
  r = await hal.get('/api/conversations');
  assert.equal(r.data.conversations.find((c) => c.user.username === 'm2_gus').lastMessage.image, true);

  // Signalée : l'administration la voit tant que le signalement est ouvert
  assert.equal((await raw(msg.image.url, admin)).status, 404);
  r = await hal.post('/api/reports', { type: 'message', id: msg.id, reason: 'harassment' });
  assert.ok(r.status < 300, JSON.stringify(r.data));
  assert.equal((await raw(msg.image.url, admin)).status, 200);

  // Retirée : plus servie à personne
  await gus.del(`/api/messages/${msg.id}`);
  assert.equal((await raw(msg.image.url, hal)).status, 404);
  assert.equal((await raw(msg.image.url, gus)).status, 404);
});

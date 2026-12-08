'use strict';
// Modération gratuite : publication masquée après 3 signalements (jusqu'à la décision de
// l'administration), image repérée sur le téléphone, et code de confirmation par e-mail.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, signup, publishVideo, nextPhone } = require('./helpers');

let srv;
let base;
let admin;
before(async () => {
  srv = await startServer();
  base = srv.base;
  admin = await signup(base, 'modadmin'); // premier compte d'une base neuve : administrateur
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
const openReports = async () => (await admin.get('/api/admin/reports')).data.reports;

test('publication masquée après 3 signalements, remise en ligne quand l’admin classe', async () => {
  const author = await signup(base, 'heldauthor');
  const viewer = await signup(base, 'heldviewer');
  const reporters = [await signup(base, 'rep1'), await signup(base, 'rep2'), await signup(base, 'rep3'), await signup(base, 'rep4')];
  const post = await publishVideo(base, author, 'Vidéo discutée #discut');

  // Deux signalements (et un doublon) : toujours visible
  await reporters[0].post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  await reporters[0].post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  await reporters[1].post('/api/reports', { type: 'post', id: post.id, reason: 'harassment' });
  assert.equal((await viewer.get(`/api/posts/${post.id}`)).status, 200);

  // Troisième personne : masquée pour les autres, visible de son auteur avec la mention
  await reporters[2].post('/api/reports', { type: 'post', id: post.id, reason: 'violence' });
  assert.equal((await viewer.get(`/api/posts/${post.id}`)).status, 404);
  assert.equal((await client(base).get(`/api/posts/${post.id}`)).status, 404);
  const own = await author.get(`/api/posts/${post.id}`);
  assert.equal(own.status, 200);
  assert.equal(own.data.post.held, true);
  // Absente du profil vu par les autres, du compteur de publications et du hashtag
  const profile = await viewer.get('/api/users/heldauthor');
  assert.equal(profile.data.user.counts.posts, 0);
  const grid = await viewer.get('/api/users/heldauthor/posts');
  assert.ok(!grid.data.posts.some((p) => p.id === post.id));
  assert.equal((await viewer.get('/api/tags/discut')).data.tag.posts, 0);
  // L'administration la voit, avec la mention « masquée »
  assert.equal((await admin.get(`/api/posts/${post.id}`)).status, 200);
  const card = (await openReports()).find((r) => r.type === 'post' && r.target?.id === post.id);
  assert.ok(card);
  assert.equal(card.target.held, true);
  assert.equal(card.reporters.length, 3);

  // « Classer » : de nouveau visible ; les mêmes personnes ne peuvent pas la masquer à nouveau
  await admin.post(`/api/admin/reports/${card.id}/resolve`, { action: 'dismiss' });
  assert.equal((await viewer.get(`/api/posts/${post.id}`)).status, 200);
  assert.equal((await author.get(`/api/posts/${post.id}`)).data.post.held, false);
  for (const r of reporters.slice(0, 3)) await r.post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  assert.equal((await viewer.get(`/api/posts/${post.id}`)).status, 200);
  // … mais trois personnes nouvelles, si
  await reporters[3].post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  await viewer.post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  assert.equal((await client(base).get(`/api/posts/${post.id}`)).status, 200);
  const extra = await signup(base, 'rep5');
  await extra.post('/api/reports', { type: 'post', id: post.id, reason: 'spam' });
  assert.equal((await client(base).get(`/api/posts/${post.id}`)).status, 404);

  // Supprimer : la publication disparaît pour de bon
  const again = (await openReports()).find((r) => r.type === 'post' && r.target?.id === post.id);
  await admin.post(`/api/admin/reports/${again.id}/resolve`, { action: 'remove' });
  assert.equal((await author.get(`/api/posts/${post.id}`)).status, 404);
});

test('commentaire signalé par 3 personnes : replié derrière un avertissement, puis rétabli', async () => {
  const owner = await signup(base, 'cmtowner');
  const writer = await signup(base, 'cmtwriter');
  const post = await publishVideo(base, owner, 'Avec commentaires');
  const { data } = await writer.post(`/api/posts/${post.id}/comments`, { body: 'Un avis tranché' });
  const id = data.comment.id;
  for (const name of ['crep1', 'crep2', 'crep3']) await (await signup(base, name)).post('/api/reports', { type: 'comment', id, reason: 'harassment' });
  const list = async () => (await owner.get(`/api/posts/${post.id}/comments`)).data.comments.find((c) => c.id === id);
  assert.deepEqual((await list()).flagged, ['Signalé par plusieurs personnes']);
  const card = (await openReports()).find((r) => r.type === 'comment' && r.target?.id === id);
  assert.equal(card.target.held, true);
  await admin.post(`/api/admin/reports/${card.id}/resolve`, { action: 'dismiss' });
  assert.equal((await list()).flagged, null);
});

test('image repérée sur le téléphone : publiée masquée, signalée automatiquement', async () => {
  const author = await signup(base, 'nsfwauthor');
  const viewer = await signup(base, 'nsfwviewer');
  const images = [await uploadPhoto(author)];
  const r = await author.post('/api/posts', { body: 'Photo', images, review: true });
  assert.equal(r.status, 201);
  assert.equal(r.data.post.held, true);
  assert.equal((await viewer.get(`/api/posts/${r.data.post.id}`)).status, 404);
  const card = (await openReports()).find((x) => x.type === 'post' && x.target?.id === r.data.post.id);
  assert.equal(card.automatic, true);
  assert.equal(card.reason, 'Image repérée par le contrôle automatique');
  assert.equal(card.target.held, true);
  // Motif réservé au contrôle automatique
  assert.equal((await viewer.post('/api/reports', { type: 'user', id: author.user.id, reason: 'nsfw' })).status, 400);
  // Modifier la description ne lève pas le masquage (seule l'administration décide)
  await author.patch(`/api/posts/${r.data.post.id}`, { body: 'Photo modifiée' });
  assert.equal((await viewer.get(`/api/posts/${r.data.post.id}`)).status, 404);
  await admin.post(`/api/admin/reports/${card.id}/resolve`, { action: 'dismiss' });
  assert.equal((await viewer.get(`/api/posts/${r.data.post.id}`)).status, 200);
  // Une publication texte n'a pas d'image à contrôler
  const text = await author.post('/api/posts', { body: 'Juste du texte', bg: 'nuit', review: true });
  assert.equal(text.status, 201);
  assert.equal(text.data.post.held, false);
});

test('code par e-mail à l’inscription : envoyé une fois le formulaire valide, puis vérifié', async () => {
  const sent = [];
  const mailSrv = await startServer({ emailVerification: true }, { mailer: { enabled: true, provider: 'test', send: async (m) => sent.push(m) } });
  try {
    const session = await client(mailSrv.base).get('/api/session');
    assert.equal(session.data.config.emailVerification, true);
    const c = client(mailSrv.base);
    const form = { username: 'mailcode', displayName: 'Mail', email: 'Mail.Code@exemple.fr', password: 'motdepasse1', birthdate: '2000-05-12', terms: true, phone: nextPhone() };
    // Formulaire invalide : aucun code envoyé
    assert.equal((await c.post('/api/auth/signup', { ...form, username: '!' })).status, 400);
    assert.equal(sent.length, 0);
    // Formulaire valide sans code : le code part, rien n'est créé
    const first = await c.post('/api/auth/signup', form);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { codeSent: true, email: 'mail.code@exemple.fr' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'mail.code@exemple.fr');
    const code = /(\d{6})/.exec(sent[0].subject)[1];
    assert.ok(sent[0].text.includes(code));
    // Renvoi immédiat : le même code reste valable, pas de nouveau courriel
    assert.equal((await c.post('/api/auth/email/code', { email: form.email })).status, 200);
    assert.equal(sent.length, 1);
    // Mauvais code, puis le bon
    const wrong = await c.post('/api/auth/signup', { ...form, emailCode: code === '000000' ? '111111' : '000000' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.data.code, 'MAIL_CODE');
    const ok = await c.post('/api/auth/signup', { ...form, emailCode: code });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    const row = await mailSrv.ctx.db.get('SELECT email_verified_at FROM users WHERE username = ?', 'mailcode');
    assert.ok(row.email_verified_at > 0);
    // Le code ne resservira pas
    const reuse = await client(mailSrv.base).post('/api/auth/signup', { ...form, username: 'mailcode2', email: 'mail.code@exemple.fr', phone: nextPhone(), emailCode: code });
    assert.equal(reuse.status, 409);
  } finally {
    await mailSrv.close();
  }
  // Sans service d'envoi configuré, l'inscription se fait sans code (comme avant)
  const off = await startServer({ emailVerification: true });
  try {
    assert.equal((await client(off.base).get('/api/session')).data.config.emailVerification, false);
    await signup(off.base, 'nocode');
    assert.equal((await client(off.base).post('/api/auth/email/code', { email: 'x@exemple.fr' })).status, 404);
  } finally {
    await off.close();
  }
});

'use strict';
// Stories 24 h : qui les voit (abonnements, compte privé, blocage), vues et « j'aime » vus par
// l'auteur, réponses envoyées en message (avec la miniature, comptées pour la flamme), anneau du profil.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup } = require('./helpers');

let srv;
let base;
before(async () => {
  srv = await startServer();
  base = srv.base;
  await signup(base, 'st_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 5)]);
async function postStory(c, caption = '') {
  const fd = new FormData();
  fd.append('image', new Blob([JPEG], { type: 'image/jpeg' }), 'story.jpg');
  if (caption) fd.append('caption', caption);
  const r = await c.post('/api/stories', fd);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.story;
}

test('stories : visibles des abonnés, comptes privés et blocages respectés', async () => {
  const mia = await signup(base, 'st_mia', { displayName: 'Mia' });
  const tom = await signup(base, 'st_tom');
  const zoe = await signup(base, 'st_zoe');
  const story = await postStory(mia, 'Coucher de soleil');
  assert.equal(story.views, 0);

  // Tom suit Mia : sa story est dans sa rangée, « à voir »
  await tom.post('/api/users/st_mia/follow');
  let r = await tom.get('/api/stories');
  const g = r.data.groups.find((x) => x.user.username === 'st_mia');
  assert.ok(g, 'la story de Mia est dans la rangée de Tom');
  assert.equal(g.allViewed, false);
  assert.equal(g.stories[0].caption, 'Coucher de soleil');
  assert.equal(g.stories[0].views, undefined, 'le nombre de vues est réservé à l’autrice');

  // Zoé ne suit pas : rien dans sa rangée, mais le profil public montre la story
  r = await zoe.get('/api/stories');
  assert.ok(!r.data.groups.some((x) => x.user.username === 'st_mia'));
  r = await zoe.get('/api/stories?user=st_mia');
  assert.equal(r.data.groups.length, 1);
  // Compte inconnu ou paramètre vide : aucune story (pas celles des abonnements)
  for (const q of ['?user=inconnu_xyz', '?user=']) {
    r = await tom.get(`/api/stories${q}`);
    assert.deepEqual(r.data.groups, [], q);
  }

  // Anneau du profil : « new » avant d'avoir vu, « seen » après ; rien pour un invité
  r = await tom.get('/api/users/st_mia');
  assert.equal(r.data.user.story, 'new');
  assert.equal((await tom.post(`/api/stories/${story.id}/view`)).status, 200);
  r = await tom.get('/api/users/st_mia');
  assert.equal(r.data.user.story, 'seen');
  const anon = await fetch(`${base}/api/users/st_mia`, { headers: { 'x-vibz': '1' } }).then((x) => x.json());
  assert.equal(anon.user.story ?? null, null);

  // Compte privé : seulement les abonnés acceptés
  await mia.patch('/api/me/settings', { privateAccount: true });
  r = await zoe.get('/api/stories?user=st_mia');
  assert.deepEqual(r.data.groups, []);
  assert.equal((await zoe.post(`/api/stories/${story.id}/view`)).status, 404, 'vue impossible sans pouvoir voir la story');
  assert.equal((await zoe.post(`/api/stories/${story.id}/like`)).status, 404);
  assert.equal((await zoe.post(`/api/stories/${story.id}/reply`, { body: 'Salut' })).status, 404);
  r = await zoe.get('/api/users/st_mia');
  assert.equal(r.data.user.story ?? null, null);
  r = await tom.get('/api/stories?user=st_mia');
  assert.equal(r.data.groups.length, 1, 'Tom, abonné, voit toujours la story');
  await mia.patch('/api/me/settings', { privateAccount: false });

  // Blocage : plus rien, dans un sens comme dans l'autre
  await mia.post('/api/users/st_zoe/block');
  r = await zoe.get('/api/stories?user=st_mia');
  assert.deepEqual(r.data.groups, []);
  assert.equal((await zoe.post(`/api/stories/${story.id}/view`)).status, 404);
  await mia.del('/api/users/st_zoe/block');
});

test('stories : vues et « j’aime » vus par l’autrice, réponse en message avec la miniature', async () => {
  const lou = await signup(base, 'st_lou', { displayName: 'Lou' });
  const max = await signup(base, 'st_max', { displayName: 'Max' });
  await max.post('/api/users/st_lou/follow');
  await lou.post('/api/users/st_max/follow');
  const story = await postStory(lou);

  // J'aime : compte comme une vue, se retire ; impossible sur sa propre story
  assert.equal((await lou.post(`/api/stories/${story.id}/like`)).status, 400);
  let r = await max.post(`/api/stories/${story.id}/like`);
  assert.deepEqual(r.data, { liked: true });
  r = await lou.get(`/api/stories/${story.id}/viewers`);
  assert.equal(r.data.users.length, 1);
  assert.equal(r.data.users[0].username, 'st_max');
  assert.equal(r.data.users[0].liked, true);
  assert.equal((await max.get(`/api/stories/${story.id}/viewers`)).status, 403, 'liste des vues réservée à l’autrice');
  r = await lou.get('/api/stories');
  const mine = r.data.groups.find((x) => x.mine);
  assert.equal(mine.stories[0].views, 1);
  assert.equal(mine.stories[0].likes, 1);
  r = await max.get('/api/stories?user=st_lou');
  assert.equal(r.data.groups[0].stories[0].liked, true);
  assert.equal(r.data.groups[0].stories[0].viewed, true);
  await max.del(`/api/stories/${story.id}/like`);
  r = await lou.get(`/api/stories/${story.id}/viewers`);
  assert.equal(r.data.users[0].liked, false, 'j’aime retiré, la vue reste');

  // Réponse : un message dans la conversation, avec la story ; chez Lou, « a répondu à ta story »
  assert.equal((await lou.post(`/api/stories/${story.id}/reply`, { body: 'moi-même' })).status, 400);
  assert.equal((await max.post(`/api/stories/${story.id}/reply`, { body: '   ' })).status, 400);
  r = await max.post(`/api/stories/${story.id}/reply`, { body: 'Trop beau 😍' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.message.story.id, story.id);
  assert.equal(r.data.message.story.image, story.media);
  assert.equal(r.data.to.username, 'st_lou');
  r = await lou.get('/api/conversations');
  const conv = r.data.conversations.find((c) => c.user.username === 'st_max');
  assert.equal(conv.lastMessage.story, true);
  assert.equal(conv.lastMessage.body, 'Trop beau 😍');
  r = await lou.get('/api/conversations/st_max');
  assert.equal(r.data.messages.at(-1).story.id, story.id);

  // Story supprimée : le message reste, la miniature est remplacée par « story expirée »
  assert.equal((await max.del(`/api/stories/${story.id}`)).status, 403);
  assert.equal((await lou.del(`/api/stories/${story.id}`)).status, 200);
  r = await lou.get('/api/conversations/st_max');
  assert.equal(r.data.messages.at(-1).story.expired, true);
  assert.equal(r.data.messages.at(-1).body, 'Trop beau 😍');
  assert.equal((await max.post(`/api/stories/${story.id}/reply`, { body: 'encore' })).status, 404);
});

test('stories : réglage « messages » respecté pour les réponses', async () => {
  const ana = await signup(base, 'st_ana');
  const bob = await signup(base, 'st_bob');
  await bob.post('/api/users/st_ana/follow');
  await ana.patch('/api/me/settings', { dmPolicy: 'none' });
  const story = await postStory(ana);
  const r = await bob.post(`/api/stories/${story.id}/reply`, { body: 'Coucou' });
  assert.equal(r.status, 403);
});

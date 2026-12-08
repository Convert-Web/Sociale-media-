'use strict';
// Fil « Pour toi » : compteurs des publications tenus à jour par la base (J'aime, commentaires,
// favoris, republications, vues, part regardée) et candidats venus de plusieurs réserves.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, client, signup, publishVideo } = require('./helpers');
const { forYou } = require('../src/feed');

let srv;
let base;
before(async () => {
  srv = await startServer();
  base = srv.base;
});
after(async () => srv.close());

// Les compteurs gardés sur la publication, comparés à un vrai recomptage
async function counters(id) {
  return srv.ctx.db.get(
    `SELECT n_likes, n_comments, n_saves, n_reposts, n_views, n_plays, n_watched, ROUND(ratio_sum, 4) AS ratio_sum,
       (SELECT COUNT(*) FROM likes WHERE post_id = p.id) AS likes,
       (SELECT COUNT(*) FROM comments WHERE post_id = p.id) AS comments,
       (SELECT COUNT(*) FROM bookmarks WHERE post_id = p.id) AS saves,
       (SELECT COUNT(*) FROM reposts WHERE post_id = p.id) AS reposts,
       (SELECT COUNT(*) FROM video_views WHERE post_id = p.id) AS views,
       (SELECT COALESCE(SUM(plays), 0) FROM video_views WHERE post_id = p.id) AS plays,
       (SELECT COUNT(*) FROM video_views WHERE post_id = p.id AND watch_ms > 0) AS watched,
       (SELECT ROUND(COALESCE(SUM(ratio), 0), 4) FROM video_views WHERE post_id = p.id AND watch_ms > 0) AS ratios
     FROM posts p WHERE p.id = ?`,
    id,
  );
}
function same(c) {
  assert.equal(c.n_likes, c.likes);
  assert.equal(c.n_comments, c.comments);
  assert.equal(c.n_saves, c.saves);
  assert.equal(c.n_reposts, c.reposts);
  assert.equal(c.n_views, c.views);
  assert.equal(c.n_plays, c.plays);
  assert.equal(c.n_watched, c.watched);
  assert.equal(c.ratio_sum, c.ratios);
}

test('compteurs : J’aime, commentaires, favoris, republications et vues suivis sans recompter', async () => {
  const maker = await signup(base, 'cmaker');
  const a = await signup(base, 'cfan1');
  const b = await signup(base, 'cfan2');
  const post = await publishVideo(base, maker, 'Compte-moi');
  for (const fan of [a, b]) {
    await fan.post(`/api/posts/${post.id}/like`);
    await fan.post(`/api/posts/${post.id}/favorite`);
    await fan.post(`/api/posts/${post.id}/repost`);
    await fan.post(`/api/posts/${post.id}/view`);
    await fan.post(`/api/posts/${post.id}/watch`, { ms: 4000, ratio: 0.5 });
  }
  await a.post(`/api/posts/${post.id}/like`); // doublon : ne compte pas
  const c1 = await a.post(`/api/posts/${post.id}/comments`, { body: 'Bravo' });
  await b.post(`/api/posts/${post.id}/comments`, { body: 'Oui !', parentId: c1.data.comment.id });
  let c = await counters(post.id);
  same(c);
  assert.deepEqual([c.n_likes, c.n_comments, c.n_saves, c.n_reposts, c.n_views, c.n_watched], [2, 2, 2, 2, 2, 2]);
  // La carte de la publication lit les mêmes compteurs
  const card = (await client(base).get(`/api/posts/${post.id}`)).data.post;
  assert.deepEqual([card.likeCount, card.commentCount, card.saveCount, card.repostCount, card.viewCount], [2, 2, 2, 2, 2]);
  // Retraits : J'aime, favori, commentaire supprimé
  await a.del(`/api/posts/${post.id}/like`);
  await a.del(`/api/posts/${post.id}/favorite`);
  await a.del(`/api/comments/${c1.data.comment.id}`);
  c = await counters(post.id);
  same(c);
  assert.equal(c.n_likes, 1);
  // Compte supprimé : tout ce qu'il avait fait disparaît des compteurs
  assert.equal((await b.del('/api/me', { password: 'motdepasse1' })).status, 200);
  c = await counters(post.id);
  same(c);
  assert.deepEqual([c.n_likes, c.n_saves, c.n_reposts, c.n_views], [0, 0, 1, 1]);
  // Total des J'aime reçus sur le profil
  const prof = (await client(base).get('/api/users/cmaker')).data.user;
  assert.equal(prof.counts.likes, 0);
});

test('réserves : une vidéo très aimée plus ancienne revient, et celles des abonnements aussi', async () => {
  const star = await signup(base, 'rstar');
  const fans = await Promise.all(['rfan1', 'rfan2', 'rfan3'].map((u) => signup(base, u)));
  const viewer = await signup(base, 'rviewer');
  const friend = await signup(base, 'rfriend');
  const loved = await publishVideo(base, star, 'Ancienne pépite');
  for (const f of fans) await f.post(`/api/posts/${loved.id}/like`);
  const fromFriend = await publishVideo(base, friend, 'Mon ami a posté');
  await viewer.post('/api/users/rfriend/follow');
  // La pépite a un mois (hors des vidéos de la semaine) ; celle de l'ami, dix jours et aucun J'aime
  const day = 86400e3;
  await srv.ctx.db.run('UPDATE posts SET created_at = ? WHERE id = ?', Date.now() - 30 * day, loved.id);
  await srv.ctx.db.run('UPDATE posts SET created_at = ? WHERE id = ?', Date.now() - 10 * day, fromFriend.id);
  // 600 publications plus récentes d'un autre compte : les deux vidéos sortent des plus récentes
  const filler = await signup(base, 'rfiller');
  await srv.ctx.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
     INSERT INTO posts (user_id, body, created_at, bg, privacy) SELECT ?, 'Texte ' || i, ? + i, 'violet', 'public' FROM n`,
    filler.user.id, Date.now(),
  );
  srv.ctx.feedPools = null;
  const me = await srv.ctx.db.get('SELECT * FROM users WHERE id = ?', viewer.user.id);
  const { posts } = await forYou(srv.ctx, me, { limit: 1000, rand: () => 0.5 });
  const ids = posts.map((p) => p.id);
  assert.ok(ids.includes(loved.id), 'la vidéo la plus aimée revient');
  assert.ok(ids.includes(fromFriend.id), 'la vidéo d’un abonnement revient');
  // Sans compte : la pépite revient aussi, la vidéo de l'ami n'a aucune raison de revenir
  srv.ctx.feedPools = null;
  const guest = (await forYou(srv.ctx, null, { limit: 1000, rand: () => 0.5 })).posts.map((p) => p.id);
  assert.ok(guest.includes(loved.id));
  assert.ok(!guest.includes(fromFriend.id));
  // Page suivante : celles déjà montrées ne reviennent pas
  const first = (await client(base).get('/api/feed/foryou')).data;
  assert.equal(first.hasMore, true);
  const next = (await client(base).get(`/api/feed/foryou?exclude=${first.posts.map((p) => p.id).join(',')}`)).data;
  assert.ok(!next.posts.some((p) => first.posts.some((q) => q.id === p.id)));
});

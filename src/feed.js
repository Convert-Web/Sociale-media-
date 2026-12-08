'use strict';
// Algorithme « Pour toi » : les candidats viennent de plusieurs réserves (récentes, qui marchent
// cette semaine, les plus aimées, celles de ses créateurs, hashtags et abonnements), puis chacun
// reçoit une note qui mêle
//   - sa qualité (J'aime, commentaires, partages, favoris, republications, rapportés à ses spectateurs),
//   - le temps qu'on reste dessus (part moyenne de la vidéo regardée),
//   - sa fraîcheur,
//   - les centres d'intérêt appris de la personne (hashtags, créateurs, sons, catégories),
//   - un coup de pouce aux nouvelles vidéos (elles doivent pouvoir trouver leur public),
//   - une part de hasard (découverte).
// Les centres d'intérêt s'apprennent de ce que l'on regarde jusqu'au bout, aime, commente, partage,
// garde en favori… et de ce que l'on passe vite ou marque « Pas intéressé ». Ils s'estompent avec le temps.
const { VIEWER, VISIBLE, getPosts } = require('./social');

const HALF_LIFE = 21 * 86400e3; // un intérêt perd la moitié de son poids en 3 semaines
const MIN_SCORE = -30;
const MAX_SCORE = 60;

// Ce qui décrit une publication pour l'algorithme
async function postSignals(db, postId) {
  const row = await db.get(
    `SELECT p.user_id, p.sound_id, p.category, (SELECT GROUP_CONCAT(tag, ' ') FROM post_tags t WHERE t.post_id = p.id) AS tags
     FROM posts p WHERE p.id = ?`,
    postId,
  );
  if (!row) return null;
  return { author: row.user_id, sound: row.sound_id, category: row.category, tags: row.tags ? row.tags.split(' ').slice(0, 12) : [] };
}

// Ajoute « weight » aux intérêts liés à une publication (ou à un créateur seul)
async function learn(ctx, userId, target, weight) {
  if (!userId || !weight) return;
  const info = typeof target === 'number' ? await postSignals(ctx.db, target) : target;
  if (!info) return;
  if (info.author === userId) return; // ses propres vidéos n'apprennent rien
  const deltas = new Map();
  const add = (kind, key, w) => {
    if (key === null || key === undefined || key === '') return;
    const k = `${kind}\u0000${key}`;
    deltas.set(k, (deltas.get(k) || 0) + w);
  };
  if (info.author) add('author', String(info.author), weight * 1.2);
  if (info.sound) add('sound', String(info.sound), weight * 0.6);
  if (info.category) add('cat', info.category, weight * 0.8);
  const tags = info.tags || [];
  const per = tags.length ? weight / Math.sqrt(tags.length) : 0;
  for (const t of tags) add('tag', t, per);
  if (!deltas.size) return;
  const keys = [...deltas.keys()].map((k) => k.split('\u0000'));
  const now = Date.now();
  const existing = await ctx.db.all(
    `SELECT kind, key, score, updated_at FROM interests WHERE user_id = ? AND (${keys.map(() => '(kind = ? AND key = ?)').join(' OR ')})`,
    userId, ...keys.flat(),
  );
  const old = new Map(existing.map((r) => [`${r.kind}\u0000${r.key}`, r]));
  const values = [];
  for (const [k, delta] of deltas) {
    const prev = old.get(k);
    const decayed = prev ? prev.score * Math.pow(0.5, Math.max(0, now - prev.updated_at) / HALF_LIFE) : 0;
    const score = Math.max(MIN_SCORE, Math.min(MAX_SCORE, decayed + delta));
    const [kind, key] = k.split('\u0000');
    values.push(userId, kind, key, Math.round(score * 1000) / 1000, now);
  }
  await ctx.db.run(
    `INSERT INTO interests (user_id, kind, key, score, updated_at) VALUES ${[...deltas.keys()].map(() => '(?, ?, ?, ?, ?)').join(', ')}
     ON CONFLICT(user_id, kind, key) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at`,
    ...values,
  );
}

// Poids des signaux
const SIGNALS = {
  like: 3,
  unlike: -3,
  comment: 4,
  share: 4,
  favorite: 3,
  repost: 3,
  follow: 6,
  notInterested: -8,
  completed: 2, // regardée jusqu'au bout (ou plusieurs fois)
  half: 1, // regardée à moitié
  skipped: -1, // passée en moins d'une seconde et demie
};

async function loadInterests(db, userId) {
  if (!userId) return null;
  const rows = await db.all('SELECT kind, key, score, updated_at FROM interests WHERE user_id = ? ORDER BY ABS(score) DESC LIMIT 400', userId);
  const now = Date.now();
  const map = { author: new Map(), sound: new Map(), cat: new Map(), tag: new Map() };
  for (const r of rows) map[r.kind]?.set(r.key, r.score * Math.pow(0.5, Math.max(0, now - r.updated_at) / HALF_LIFE));
  return map;
}

const squash = (x, k) => Math.tanh(x / k);

function score(row, interests, now, rand) {
  const ageH = Math.max(0, (now - row.created_at) / 3.6e6);
  const fresh = Math.exp(-ageH / 120); // ~5 jours
  const viewers = Math.max(row.viewers, Math.round((row.guest_views || 0) / 2));
  const engagement = row.likes + 2 * row.comments + 3 * (row.share_count || 0) + 2 * row.saves + 2 * row.reposts;
  const quality = Math.min(1, ((engagement + 1) / (viewers + 8)) * 1.6);
  // Part regardée, lissée (une vidéo peu vue reste proche de la moyenne)
  const completion = (row.completion * row.watched + 0.45 * 6) / (row.watched + 6);
  // Nouvelle vidéo : coup de pouce pour qu'elle trouve son public
  const boost = viewers < 20 ? 0.22 * (1 - viewers / 20) : 0;
  let personal = 0;
  if (interests) {
    personal += squash(interests.author.get(String(row.user_id)) || 0, 8) * 0.9;
    if (row.sound_id) personal += squash(interests.sound.get(String(row.sound_id)) || 0, 6) * 0.35;
    if (row.category) personal += squash(interests.cat.get(row.category) || 0, 8) * 0.5;
    const tags = row.tags ? row.tags.split(' ') : [];
    let t = 0;
    for (const tag of tags) t += interests.tag.get(tag) || 0;
    if (tags.length) personal += squash(t / Math.sqrt(tags.length), 6) * 0.7;
    if (row.follows) personal += 0.25;
  }
  let s = 0.3 * quality + 0.22 * completion + 0.16 * fresh + 0.3 * Math.max(-1, Math.min(1.5, personal)) + boost + 0.12 * rand();
  if (row.seen) s -= 0.6; // déjà vue : seulement quand il n'y a plus de nouveautés
  return s;
}

// Publication qui montre quelque chose (vidéo, photos ou fond de couleur)
const HAS_MEDIA = '(p.video_id IS NOT NULL OR p.image IS NOT NULL OR p.bg IS NOT NULL)';
const FRESH = 250; // les plus récentes, relues à chaque page
const SHARED_TTL = 5 * 60e3; // réserves communes gardées 5 min par instance

// Réserves communes à tout le monde, gardées quelques minutes : ce qui marche cette semaine et les
// vidéos les plus aimées de toujours (une bonne vidéo plus ancienne peut ainsi revenir). Seuls des
// numéros de publications : ce que chacun a le droit de voir est vérifié ensuite, pour chacun.
async function sharedPools(ctx, now) {
  const cached = ctx.feedPools;
  if (cached && now - cached.at < SHARED_TTL) return cached;
  const [week, best] = await Promise.all([
    ctx.db.all(
      `SELECT p.id FROM posts p WHERE p.created_at >= ? AND ${HAS_MEDIA} AND p.privacy = 'public'
       ORDER BY (p.n_likes + 2 * p.n_comments + 3 * p.share_count + 2 * p.n_saves + 2 * p.n_reposts + 1.0) / (MAX(p.n_views, p.guest_views / 2) + 8) DESC
       LIMIT 120`,
      now - 7 * 86400e3,
    ),
    ctx.db.all(`SELECT p.id FROM posts p WHERE p.n_likes > 0 AND ${HAS_MEDIA} AND p.privacy = 'public' ORDER BY p.n_likes DESC LIMIT 200`),
  ]);
  ctx.feedPools = { at: now, week: week.map((r) => r.id), best: best.map((r) => r.id) };
  return ctx.feedPools;
}

// Réserves propres à la personne : derniers posts de ses créateurs et hashtags préférés, et ce que
// ses abonnements ont publié ces deux dernières semaines (quelques lignes par source, pas plus)
async function personalPool(ctx, viewer, interests, now) {
  if (!viewer?.id || !interests) return [];
  const top = (map, n) => [...map.entries()].filter(([, s]) => s > 0.5).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  const parts = [];
  const args = [];
  for (const author of top(interests.author, 6).map(Number).filter((n) => n > 0 && n !== viewer.id)) {
    parts.push(`SELECT id FROM (SELECT p.id FROM posts p WHERE p.user_id = ? AND ${HAS_MEDIA} ORDER BY p.id DESC LIMIT 6)`);
    args.push(author);
  }
  for (const tag of top(interests.tag, 6)) {
    parts.push('SELECT id FROM (SELECT t.post_id AS id FROM post_tags t WHERE t.tag = ? ORDER BY t.post_id DESC LIMIT 6)');
    args.push(tag);
  }
  parts.push(
    `SELECT id FROM (SELECT p.id FROM follows f JOIN posts p ON p.user_id = f.followee_id
     WHERE f.follower_id = ? AND p.created_at >= ? AND ${HAS_MEDIA} ORDER BY p.id DESC LIMIT 40)`,
  );
  args.push(viewer.id, now - 14 * 86400e3);
  const rows = await ctx.db.all(parts.join(' UNION '), ...args);
  return rows.map((r) => r.id);
}

// Quelques éléments tirés au hasard d'une liste
function sample(list, n, rand) {
  if (list.length <= n) return list;
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

// Une page de « Pour toi » : exclude = publications déjà montrées pendant cette visite.
// Les candidats viennent de plusieurs réserves (les plus récentes, celles qui marchent cette
// semaine, les plus aimées de toujours, celles de ses créateurs, hashtags et abonnements), puis
// chacun reçoit sa note. Les compteurs sont lus sur la publication : rien n'est recompté.
async function forYou(ctx, viewer, { exclude = [], limit = 8, rand = Math.random } = {}) {
  const vid = viewer?.id || 0;
  const ex = exclude.slice(-300);
  const exSet = new Set(ex);
  const exSql = ex.length ? `AND p.id NOT IN (${ex.map(() => '?').join(',')})` : '';
  const now = Date.now();
  // Fil non personnalisé (réglage) : seulement popularité, fraîcheur et découverte
  const interests = viewer && viewer.personalized === 0 ? null : await loadInterests(ctx.db, vid);
  const [fresh, shared, personal, open] = await Promise.all([
    ctx.db.all(`SELECT p.id FROM posts p WHERE ${HAS_MEDIA} ${exSql} ORDER BY p.id DESC LIMIT ${FRESH}`, ...ex),
    sharedPools(ctx, now),
    personalPool(ctx, viewer, interests, now),
    // Sujet du jour en cours : ses réponses ne se voient qu'une fois qu'on a soi-même répondu
    ctx.db.get('SELECT id FROM subjects WHERE opens_at <= ? AND closes_at > ? ORDER BY id DESC LIMIT 1', now, now),
  ]);
  const ids = [...new Set([...fresh.map((r) => r.id), ...shared.week, ...sample(shared.best, 60, rand), ...personal])].filter((id) => !exSet.has(id));
  const rows = ids.length
    ? await ctx.db.all(
      `SELECT p.id, p.user_id, p.sound_id, p.category, p.created_at, p.share_count, p.guest_views,
         p.n_likes AS likes, p.n_comments AS comments, p.n_saves AS saves, p.n_reposts AS reposts,
         p.n_views AS viewers, p.n_watched AS watched,
         CASE WHEN p.n_watched > 0 THEN p.ratio_sum / p.n_watched ELSE 0 END AS completion,
         (SELECT GROUP_CONCAT(t.tag, ' ') FROM post_tags t WHERE t.post_id = p.id) AS tags,
         EXISTS(SELECT 1 FROM video_views vv WHERE vv.post_id = p.id AND vv.user_id = v.id) AS seen,
         EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = v.id AND f.followee_id = p.user_id) AS follows
       FROM ${VIEWER} CROSS JOIN posts p JOIN users u ON u.id = p.user_id
       WHERE p.id IN (${ids.map(() => '?').join(',')}) AND ${HAS_MEDIA} AND p.user_id != v.id AND ${VISIBLE}
         AND NOT EXISTS (SELECT 1 FROM not_interested ni WHERE ni.user_id = v.id AND (ni.post_id = p.id OR (ni.post_id = 0 AND ni.author_id = p.user_id)))
         AND (p.subject_id IS NULL OR p.subject_id != ? OR EXISTS (SELECT 1 FROM posts mine WHERE mine.subject_id = p.subject_id AND mine.user_id = v.id))`,
      vid, ...ids, open?.id || 0,
    )
    : [];
  const scored = rows.map((r) => ({ r, s: score(r, interests, now, rand) })).sort((a, b) => b.s - a.s);
  // Variété : un même créateur et un même son une fois par page (sauf s'il ne reste que lui)
  const picked = [];
  const authors = new Set();
  const sounds = new Set();
  for (const pass of [true, false]) {
    for (const x of scored) {
      if (picked.length >= limit) break;
      if (picked.includes(x)) continue;
      if (pass && (authors.has(x.r.user_id) || (x.r.sound_id && sounds.has(x.r.sound_id)))) continue;
      picked.push(x);
      authors.add(x.r.user_id);
      if (x.r.sound_id) sounds.add(x.r.sound_id);
    }
  }
  const posts = await getPosts(ctx, picked.map((x) => x.r.id), viewer);
  // D'autres pages : des candidats pas encore montrés, ou des publications plus anciennes
  return { posts, hasMore: scored.length > picked.length || fresh.length === FRESH };
}

// « Abonnements » : publications et republications des comptes suivis, de la plus récente à la plus ancienne
async function followingFeed(ctx, viewer, { before = null, limit = 10 } = {}) {
  const items = await ctx.db.all(
    `SELECT post_id, at, reposter_id FROM (
       SELECT p.id AS post_id, p.created_at AS at, NULL AS reposter_id FROM posts p
       WHERE p.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?) AND (p.video_id IS NOT NULL OR p.image IS NOT NULL OR p.bg IS NOT NULL)
       UNION ALL
       SELECT r.post_id, r.created_at AS at, r.user_id AS reposter_id FROM reposts r
       WHERE r.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?)
     ) WHERE (? IS NULL OR at < ?) ORDER BY at DESC LIMIT ?`,
    viewer.id, viewer.id, before, before, limit * 2,
  );
  const seen = new Set();
  const order = [];
  for (const it of items) {
    if (seen.has(it.post_id)) continue;
    seen.add(it.post_id);
    order.push(it);
  }
  const posts = await getPosts(ctx, order.map((x) => x.post_id), viewer);
  const reposters = order.filter((x) => x.reposter_id).map((x) => x.reposter_id);
  const names = reposters.length
    ? new Map((await ctx.db.all(`SELECT id, username, display_name FROM users WHERE id IN (${reposters.map(() => '?').join(',')})`, ...reposters)).map((u) => [u.id, u]))
    : new Map();
  const by = new Map(order.map((x) => [x.post_id, x.reposter_id]));
  for (const p of posts) {
    const r = names.get(by.get(p.id));
    if (r && p.author.id !== r.id) p.repostedBy = { username: r.username, displayName: r.display_name };
  }
  const last = items[items.length - 1];
  return { posts: posts.filter((p) => !p.mine || p.repostedBy), cursor: items.length === limit * 2 && last ? last.at : null };
}

// « Amis » : publications des abonnements réciproques
async function friendsFeed(ctx, viewer, { before = null, limit = 10 } = {}) {
  const rows = await ctx.db.all(
    `SELECT p.id FROM posts p
     WHERE p.user_id IN (SELECT a.followee_id FROM follows a JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = a.follower_id WHERE a.follower_id = ?)
       AND (p.video_id IS NOT NULL OR p.image IS NOT NULL OR p.bg IS NOT NULL) AND (? IS NULL OR p.id < ?)
     ORDER BY p.id DESC LIMIT ?`,
    viewer.id, before, before, limit,
  );
  const posts = await getPosts(ctx, rows.map((r) => r.id), viewer);
  return { posts, cursor: rows.length === limit ? rows[rows.length - 1].id : null };
}

module.exports = { forYou, followingFeed, friendsFeed, learn, postSignals, loadInterests, score, SIGNALS };

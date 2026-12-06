'use strict';
// Récap de l'année (« Ton année sur AURUM ») : ce qu'un compte a regardé, publié et partagé entre
// le 1er janvier et le 31 décembre, heure de Paris. Calculé à la demande, rien n'est stocké.
const { authorOf, getPost } = require('./social');
const { levelOf, LEVELS } = require('./flames');

const FIRST_YEAR = 2024;

// Minuit le 1er janvier à Paris (heure d'hiver : UTC+1)
const yearStart = (y) => Date.UTC(y, 0, 1) - 3600e3;

// Heure d'été à Paris : du dernier dimanche de mars au dernier dimanche d'octobre, à 1 h UTC
function lastSunday(y, month) {
  const last = new Date(Date.UTC(y, month + 1, 0));
  return Date.UTC(y, month, last.getUTCDate() - last.getUTCDay(), 1);
}
// Numéro du jour de Paris d'un instant (colonne en millisecondes), pour compter les jours distincts.
// Les bornes sont des nombres calculés ici, jamais une saisie : elles peuvent être écrites dans la requête.
const parisDay = (col, y) =>
  `CAST((${col} + CASE WHEN ${col} >= ${lastSunday(y, 2)} AND ${col} < ${lastSunday(y, 9)} THEN 7200000 ELSE 3600000 END) / 86400000 AS INTEGER)`;

const PARIS = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric' });
function parisYearMonth(now) {
  const parts = Object.fromEntries(PARIS.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month) };
}

// Année en cours à Paris
const parisYear = (now = Date.now()) => parisYearMonth(now).year;

// Année du récap montrée par défaut : celle en cours, ou la précédente tout le mois de janvier
function recapYear(now = Date.now()) {
  const { year, month } = parisYearMonth(now);
  return month === 1 ? year - 1 : year;
}
// Saison du récap (mise en avant dans l'application) : décembre et janvier
function recapSeason(now = Date.now()) {
  const { month } = parisYearMonth(now);
  return month === 12 || month === 1;
}

// Comptes montrés : pas les comptes suspendus ni les robots, et rien d'un compte bloqué (dans un sens
// ou dans l'autre). Paramètres : identifiant du compte, deux fois.
const SHOWN = (col) => `${col} IN (SELECT id FROM users WHERE banned_at IS NULL AND is_bot = 0)
  AND ${col} NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)`;

const userOf = (row) => (row ? { ...authorOf(row), private: Boolean(row.private_account) } : null);
async function loadUsers(ctx, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return new Map();
  const rows = await ctx.db.all(
    `SELECT id AS user_id, username, display_name, avatar, verified_at, private_account FROM users WHERE id IN (${list.map(() => '?').join(',')})`,
    ...list,
  );
  return new Map(rows.map((r) => [r.user_id, userOf(r)]));
}

// Nombres à la française : 12 345 (espace fine insécable)
const fr = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');

// Ce qui ressort de l'année, par ordre de priorité. Jamais le nom d'une autre personne : le titre
// et sa phrase peuvent être partagés
function personaOf(r) {
  const v = r.viewer;
  const c = r.creator;
  const s = r.social;
  if (c.posts >= 10) return { key: 'createur', title: 'Machine à créer', line: `${fr(c.posts)} publications en ${r.year}.` };
  if (s.flame && s.flame.points >= 30) return { key: 'flamme', title: 'Flamme éternelle', line: `Un record de ${fr(s.flame.points)} flammes.` };
  if (s.messages >= 300) return { key: 'bavard', title: 'Pilier de la discussion', line: `${fr(s.messages)} messages envoyés.` };
  if (v.likes >= 300) return { key: 'coeur', title: 'Cœur sur la main', line: `${fr(v.likes)} j’aime donnés.` };
  if (c.followers >= 20) return { key: 'montee', title: 'En pleine montée', line: `${fr(c.followers)} nouveaux abonnés.` };
  if (v.tags.length >= 3 && v.videos >= 100) return { key: 'curieux', title: 'Esprit curieux', line: `De #${v.tags[0]} à #${v.tags[2]}, tu as tout exploré.` };
  if (v.videos >= 50) return { key: 'lynx', title: 'Œil de lynx', line: `${fr(v.videos)} vidéos regardées.` };
  if (r.memberSince >= r.from && r.memberSince < r.to) return { key: 'recrue', title: 'Nouvelle recrue', line: `Ta première année sur AURUM.` };
  return { key: 'libre', title: 'Esprit libre', line: 'Tu passes quand tu veux, à ton rythme.' };
}

async function buildRecap(ctx, user, year) {
  const { db } = ctx;
  const me = user.id;
  const from = yearStart(year);
  const to = yearStart(year + 1);
  const span = [from, to];
  const [watch, creators, tags, given, posts, received, followers, top, sent, friend, flame, lives] = await Promise.all([
    // Vidéos des autres regardées pour la première fois cette année (une lecture d'au moins une
    // seconde : un passage plus court n'est pas compté)
    db.get(
      `SELECT COUNT(*) AS videos, COALESCE(SUM(vv.watch_ms), 0) AS ms, COUNT(DISTINCT ${parisDay('vv.created_at', year)}) AS days
       FROM video_views vv JOIN posts p ON p.id = vv.post_id
       WHERE vv.user_id = ? AND vv.plays > 0 AND vv.created_at >= ? AND vv.created_at < ? AND p.user_id != ?`,
      me, ...span, me,
    ),
    // Comptes les plus regardés (le temps compte, et chaque vidéo vaut 15 secondes)
    db.all(
      `SELECT p.user_id, COUNT(*) AS videos, COALESCE(SUM(vv.watch_ms), 0) AS ms
       FROM video_views vv JOIN posts p ON p.id = vv.post_id
       WHERE vv.user_id = ? AND vv.plays > 0 AND vv.created_at >= ? AND vv.created_at < ? AND p.user_id != ? AND ${SHOWN('p.user_id')}
       GROUP BY p.user_id ORDER BY COALESCE(SUM(vv.watch_ms), 0) + COUNT(*) * 15000 DESC, p.user_id ASC LIMIT 3`,
      me, ...span, me, me, me,
    ),
    db.all(
      `SELECT MIN(pt.tag) AS tag, COUNT(*) AS n FROM video_views vv JOIN post_tags pt ON pt.post_id = vv.post_id
       WHERE vv.user_id = ? AND vv.plays > 0 AND vv.created_at >= ? AND vv.created_at < ?
       GROUP BY lower(pt.tag) ORDER BY n DESC, lower(pt.tag) ASC LIMIT 3`,
      me, ...span,
    ),
    db.get(
      `SELECT (SELECT COUNT(*) FROM likes WHERE user_id = ? AND created_at >= ? AND created_at < ?) AS likes,
              (SELECT COUNT(*) FROM comments WHERE user_id = ? AND created_at >= ? AND created_at < ?) AS comments`,
      me, ...span, me, ...span,
    ),
    db.get(
      'SELECT COUNT(*) AS posts, COALESCE(SUM(video_id IS NOT NULL), 0) AS videos FROM posts WHERE user_id = ? AND created_at >= ? AND created_at < ?',
      me, ...span,
    ),
    // Reçus des autres : lectures (jours de l'année), j'aime et commentaires
    db.get(
      `SELECT (SELECT COALESCE(SUM(vd.plays), 0) FROM view_days vd JOIN posts p ON p.id = vd.post_id
                WHERE p.user_id = ? AND vd.day >= ? AND vd.day <= ?) AS views,
              (SELECT COUNT(*) FROM likes l JOIN posts p ON p.id = l.post_id
                WHERE p.user_id = ? AND l.user_id != ? AND l.created_at >= ? AND l.created_at < ?) AS likes,
              (SELECT COUNT(*) FROM comments c JOIN posts p ON p.id = c.post_id
                WHERE p.user_id = ? AND c.user_id != ? AND c.created_at >= ? AND c.created_at < ?) AS comments`,
      me, `${year}-01-01`, `${year}-12-31`, me, me, ...span, me, me, ...span,
    ),
    db.get('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ? AND created_at >= ? AND created_at < ?', me, ...span),
    // Publication de l'année qui a le plus fait réagir : commentaires, j'aime, puis lectures
    db.get(
      `SELECT p.id, (SELECT COUNT(*) FROM comments WHERE post_id = p.id AND user_id != p.user_id) * 15
                    + (SELECT COUNT(*) FROM likes WHERE post_id = p.id) * 10
                    + COALESCE((SELECT SUM(plays) FROM view_days WHERE post_id = p.id), 0) AS score
       FROM posts p WHERE p.user_id = ? AND p.created_at >= ? AND p.created_at < ?
       ORDER BY score DESC, p.id DESC LIMIT 1`,
      me, ...span,
    ),
    db.get('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at >= ? AND created_at < ? AND deleted_at IS NULL', me, ...span),
    // Personne avec qui on a le plus échangé
    db.get(
      `SELECT other, COUNT(*) AS n FROM (
         SELECT recipient_id AS other FROM messages WHERE sender_id = ? AND created_at >= ? AND created_at < ? AND deleted_at IS NULL
         UNION ALL
         SELECT sender_id AS other FROM messages WHERE recipient_id = ? AND created_at >= ? AND created_at < ? AND deleted_at IS NULL
       ) WHERE ${SHOWN('other')}
       GROUP BY other ORDER BY n DESC, other ASC LIMIT 1`,
      me, ...span, me, ...span, me, me,
    ),
    // Plus belle flamme : record atteint cette année
    db.get(
      `SELECT other_id, best FROM flames WHERE user_id = ? AND best >= ? AND best_at >= ? AND best_at < ? AND ${SHOWN('other_id')}
       ORDER BY best DESC, best_at ASC LIMIT 1`,
      me, LEVELS[0].min, ...span, me, me,
    ),
    db.get(
      'SELECT COUNT(*) AS n, COALESCE(MAX(peak_viewers), 0) AS peak FROM lives WHERE user_id = ? AND started_at >= ? AND started_at < ?',
      me, ...span,
    ),
  ]);

  const people = await loadUsers(ctx, [...creators.map((c) => c.user_id), friend?.other, flame?.other_id]);
  const topPost = top ? await getPost(ctx, top.id, user) : null;
  const level = flame ? LEVELS[levelOf(flame.best) - 1] : null;

  const out = {
    year,
    from,
    to,
    finished: Date.now() >= to,
    user: { username: user.username, displayName: user.display_name, avatar: user.avatar || null },
    memberSince: user.created_at,
    viewer: {
      videos: watch.videos,
      minutes: Math.round(watch.ms / 60000),
      days: watch.days,
      likes: given.likes,
      comments: given.comments,
      creators: creators.map((c) => ({ ...people.get(c.user_id), videos: c.videos, minutes: Math.round(c.ms / 60000) })).filter((c) => c.username),
      tags: tags.map((t) => t.tag),
    },
    creator: {
      posts: posts.posts,
      videos: posts.videos,
      views: received.views,
      likes: received.likes,
      comments: received.comments,
      followers: followers.n,
      top: topPost
        ? {
            id: topPost.id,
            url: `/@${topPost.author.username}/video/${topPost.id}`,
            image: topPost.video?.poster || topPost.images[0] || null,
            body: topPost.body,
            bg: topPost.bg,
            likes: topPost.likeCount,
            views: topPost.viewCount,
          }
        : null,
    },
    social: {
      messages: sent.n,
      friend: friend && people.get(friend.other) ? { user: people.get(friend.other), messages: friend.n } : null,
      flame: flame && people.get(flame.other_id) ? { user: people.get(flame.other_id), points: flame.best, level: level ? { emoji: level.emoji, name: level.name } : null } : null,
      lives: { count: lives.n, peak: lives.peak },
    },
  };
  out.persona = personaOf(out);
  return out;
}

module.exports = { FIRST_YEAR, fr, yearStart, lastSunday, parisYear, recapYear, recapSeason, buildRecap };

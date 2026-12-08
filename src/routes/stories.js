'use strict';
const express = require('express');
const { requireAuth } = require('../auth');
const { fail, text, intParam } = require('../http');
const { throttle } = require('../antispam');
const { assertClean } = require('../contentFilter');
const { single, saveImage, deleteUpload } = require('../uploads');
const { authorOf } = require('../social');
const V = require('../videos');
const { attachVideo } = require('./videos');

const DAY = 24 * 3600 * 1000;

// Stories qu'un compte peut voir : les siennes ; sinon celles d'un compte non suspendu, sans blocage
// dans un sens ou dans l'autre, public ou suivi (compte privé : abonnés acceptés seulement).
// Paramètres : identifiant du spectateur, quatre fois.
const CAN_SEE = `(s.user_id = ? OR (u.banned_at IS NULL AND u.is_bot = 0
  AND (u.private_account = 0 OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.followee_id = s.user_id))
  AND s.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)))`;

// Story encore en ligne et visible par ce compte (sinon null)
async function visibleStory(ctx, viewerId, id) {
  const storyId = intParam(id);
  if (!storyId || !viewerId) return null;
  return (
    (await ctx.db.get(
      `SELECT s.* FROM stories s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ? AND ${CAN_SEE}`,
      storyId, Date.now(), viewerId, viewerId, viewerId, viewerId,
    )) || null
  );
}

function storyRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;
  r.use('/stories', requireAuth);

  // Suppression des stories expirées (au plus une fois toutes les 10 minutes)
  let lastCleanup = 0;
  async function cleanup() {
    const now = Date.now();
    if (now - lastCleanup < 10 * 60 * 1000) return;
    lastCleanup = now;
    const old = await db.all('SELECT id, media, video_id FROM stories WHERE expires_at <= ?', now);
    for (const s of old) {
      await db.run('DELETE FROM story_views WHERE story_id = ?', s.id);
      await db.run('DELETE FROM stories WHERE id = ?', s.id);
      deleteUpload(ctx, s.media);
      await V.removeVideo(ctx, s.video_id); // story vidéo : effacée avec la story
    }
  }

  const mustSee = async (req) => {
    const story = await visibleStory(ctx, req.user.id, req.params.id);
    if (!story) fail(404, 'Cette story n’est plus disponible.');
    return story;
  };

  const serialize = (row, me) => ({
    id: row.id,
    media: row.media,
    video: row.video_id
      ? { url: V.videoUrl(row.video_id, V.TYPES[row.v_mime] || 'mp4', row.v_storage), duration: row.v_duration || null, width: row.v_width || null, height: row.v_height || null, size: row.v_size || null }
      : null,
    caption: row.caption,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    viewed: row.user_id === me || Boolean(row.viewed),
    liked: Boolean(row.liked),
    // Pour l'auteur seulement : combien l'ont vue, combien l'ont aimée
    views: row.user_id === me ? row.views : undefined,
    likes: row.user_id === me ? row.likes : undefined,
  });

  // Stories actives : les siennes et celles des comptes suivis (?user=nom : celles d'un seul compte),
  // regroupées par compte : les siennes, puis les non vues, puis les vues.
  r.get('/stories', async (req, res) => {
    await cleanup();
    const me = req.user.id;
    let one = null;
    if (req.query.user !== undefined) {
      one = typeof req.query.user === 'string' && req.query.user ? await db.get('SELECT id FROM users WHERE username = ?', req.query.user) : null;
      if (!one) return res.json({ groups: [] });
    }
    const rows = await db.all(
      `SELECT s.id, s.user_id, s.media, s.caption, s.created_at, s.expires_at, s.video_id,
              vid.mime AS v_mime, vid.storage AS v_storage, vid.duration AS v_duration, vid.width AS v_width, vid.height AS v_height, vid.size AS v_size,
              u.username, u.display_name, u.avatar, u.verified_at,
              sv.viewed_at AS viewed, sv.liked_at AS liked,
              (SELECT COUNT(*) FROM story_views x WHERE x.story_id = s.id) AS views,
              (SELECT COUNT(*) FROM story_views x WHERE x.story_id = s.id AND x.liked_at IS NOT NULL) AS likes
       FROM stories s JOIN users u ON u.id = s.user_id
       LEFT JOIN videos vid ON vid.id = s.video_id
       LEFT JOIN story_views sv ON sv.story_id = s.id AND sv.user_id = ?
       WHERE s.expires_at > ?
         AND ${one ? 's.user_id = ?' : '(s.user_id = ? OR s.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?))'}
         AND ${CAN_SEE}
       ORDER BY s.id ASC LIMIT 1000`,
      me, Date.now(), ...(one ? [one.id] : [me, me]), me, me, me, me,
    );
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.user_id)) groups.set(row.user_id, { user: authorOf(row), mine: row.user_id === me, stories: [] });
      groups.get(row.user_id).stories.push(serialize(row, me));
    }
    const list = [...groups.values()].map((g) => ({
      ...g,
      allViewed: g.stories.every((s) => s.viewed),
      latest: g.stories[g.stories.length - 1].createdAt,
    }));
    list.sort((a, b) => (b.mine - a.mine) || (a.allViewed - b.allViewed) || (b.latest - a.latest));
    res.json({ groups: list });
  });

  // Story photo (champ « image ») ou vidéo (« video » : identifiant d'une vidéo déjà envoyée)
  r.post('/stories', single('image'), async (req, res) => {
    await throttle(ctx, req.user, 'story');
    const video = typeof req.body?.video === 'string' && req.body.video ? await attachVideo(ctx, req.user, req.body.video) : null;
    if (req.body?.video && !video) fail(400, 'La vidéo n’a pas été entièrement envoyée. Réessaie.');
    if (!req.file && !video) fail(400, 'Ajoute une photo ou une vidéo à ta story.');
    const caption = text(req.body?.caption, { field: 'Légende', max: 200 });
    assertClean('Légende', caption);
    const media = video ? video.poster || '' : await saveImage(ctx, req.file);
    const now = Date.now();
    const { lastInsertRowid } = await db.run(
      'INSERT INTO stories (user_id, media, video_id, caption, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      req.user.id, media, video ? video.id : null, caption, now, now + DAY,
    );
    res.status(201).json({
      story: serialize(
        {
          id: lastInsertRowid, user_id: req.user.id, media, caption, created_at: now, expires_at: now + DAY, video_id: video ? video.id : null,
          v_mime: video?.mime, v_storage: video?.storage, v_duration: video?.duration, v_width: video?.width, v_height: video?.height, v_size: video?.size, views: 0, likes: 0,
        },
        req.user.id,
      ),
    });
  });

  r.post('/stories/:id/view', async (req, res) => {
    // mustSee vérifie déjà compte suspendu, compte privé et blocages
    const story = await mustSee(req);
    if (story.user_id !== req.user.id) {
      await db.run('INSERT OR IGNORE INTO story_views (story_id, user_id, viewed_at) VALUES (?, ?, ?)', story.id, req.user.id, Date.now());
    }
    res.json({ ok: true });
  });

  // « J'aime » : vu par l'auteur dans la liste des vues (aimer vaut aussi pour « vue »)
  r.post('/stories/:id/like', async (req, res) => {
    const story = await mustSee(req);
    if (story.user_id === req.user.id) fail(400, 'Tu ne peux pas aimer ta propre story.');
    const now = Date.now();
    await db.run(
      `INSERT INTO story_views (story_id, user_id, viewed_at, liked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(story_id, user_id) DO UPDATE SET liked_at = excluded.liked_at`,
      story.id, req.user.id, now, now,
    );
    res.json({ liked: true });
  });

  r.delete('/stories/:id/like', async (req, res) => {
    const story = await mustSee(req);
    await db.run('UPDATE story_views SET liked_at = NULL WHERE story_id = ? AND user_id = ?', story.id, req.user.id);
    res.json({ liked: false });
  });

  r.get('/stories/:id/viewers', async (req, res) => {
    const story = await mustSee(req);
    if (story.user_id !== req.user.id) fail(403, 'Seul l’auteur voit qui a regardé sa story.');
    const rows = await db.all(
      `SELECT u.id AS user_id, u.username, u.display_name, u.avatar, u.verified_at, sv.viewed_at, sv.liked_at
       FROM story_views sv JOIN users u ON u.id = sv.user_id
       WHERE sv.story_id = ? AND u.banned_at IS NULL
       ORDER BY (sv.liked_at IS NOT NULL) DESC, sv.viewed_at DESC LIMIT 500`,
      story.id,
    );
    res.json({ users: rows.map((row) => ({ ...authorOf(row), viewedAt: row.viewed_at, liked: Boolean(row.liked_at) })) });
  });

  r.delete('/stories/:id', async (req, res) => {
    const storyId = intParam(req.params.id);
    const story = storyId && (await db.get('SELECT * FROM stories WHERE id = ? AND expires_at > ?', storyId, Date.now()));
    if (!story) fail(404, 'Cette story n’est plus disponible.');
    if (story.user_id !== req.user.id && !req.user.is_admin) fail(403, 'Action non autorisée.');
    await db.run('DELETE FROM story_views WHERE story_id = ?', story.id);
    await db.run('DELETE FROM stories WHERE id = ?', story.id);
    deleteUpload(ctx, story.media);
    await V.removeVideo(ctx, story.video_id);
    res.json({ ok: true });
  });

  return r;
}

module.exports = storyRoutes;
module.exports.visibleStory = visibleStory;

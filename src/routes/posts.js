'use strict';
const express = require('express');
const { requireAuth } = require('../auth');
const { fail, text, intParam, flag } = require('../http');
const { throttle } = require('../antispam');
const { moderate, autoReport, imageReport } = require('../contentFilter');
const { single, saveImage, deleteUpload, deleteUploads } = require('../uploads');
const { getPost, notify, retractNotification, notifyMentions, isBlocked, VIEWER, VISIBLE_OR_ADMIN, SOUND_OPEN } = require('../social');
const { deletePost } = require('../accounts');
const { extractTags } = require('../tags');
const { learn, SIGNALS } = require('../feed');
const { attachVideo } = require('./videos');
const { CATEGORY_IDS } = require('../catalog');
const { dayOf } = require('../analytics');
const { canAnswer } = require('../subjects');

// Filtres (appliqués à la lecture, la vidéo d'origine n'est jamais recompressée)
const FILTERS = ['vif', 'chaud', 'froid', 'noir', 'vintage', 'reve', 'neon', 'sepia', 'contraste', 'pastel', 'nuit', 'doux'];
// Fonds des publications « texte »
const BACKGROUNDS = ['violet', 'rose', 'ocean', 'soleil', 'menthe', 'nuit', 'feu', 'ciel'];
const PRIVACY = ['public', 'friends', 'private'];
const MAX_IMAGES = 20;
const PENDING_PHOTOS = 40; // photos envoyées mais pas encore publiées, par compte (deux publications)

const num = (v, min, max, d) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : d);

// Compteurs des visiteurs sans compte (vues, temps regardé, partages) : une fois par adresse et par
// vidéo sur une période, pour qu'un script ne puisse pas les gonfler à volonté
const guestHits = new Map();
const guestKey = (req, key) => `${req.ip}|${key}`;
function guestMark(req, key, now = Date.now()) {
  if (guestHits.size > 50000) guestHits.clear();
  guestHits.set(guestKey(req, key), now);
}
function guestOnce(req, key, ms) {
  const now = Date.now();
  const last = guestHits.get(guestKey(req, key));
  if (last && now - last < ms) return false;
  guestMark(req, key, now);
  return true;
}
// Dernier passage noté pour cette adresse (0 : aucun)
const guestLast = (req, ...keys) => Math.max(0, ...keys.map((k) => guestHits.get(guestKey(req, k)) || 0));
const PLAY_GAP = 30e3; // une lecture comptée au plus toutes les 30 s par personne et par vidéo

// Effets de la vidéo : filtre, textes et autocollants posés par-dessus (positions de 0 à 1)
function cleanFx(raw) {
  if (!raw) return null;
  let fx = raw;
  if (typeof raw === 'string') {
    try {
      fx = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!fx || typeof fx !== 'object') return null;
  const out = {};
  if (FILTERS.includes(fx.filter)) out.filter = fx.filter;
  if (Array.isArray(fx.overlays)) {
    const list = [];
    for (const o of fx.overlays.slice(0, 12)) {
      if (!o || typeof o !== 'object') continue;
      const base = { x: num(o.x, 0, 1, 0.5), y: num(o.y, 0, 1, 0.5), rot: num(o.rot, -180, 180, 0) };
      if (o.kind === 'sticker' && typeof o.emoji === 'string' && o.emoji.trim()) {
        list.push({ kind: 'sticker', emoji: o.emoji.trim().slice(0, 16), size: num(o.size, 0.04, 0.6, 0.16), ...base });
      } else if (o.kind === 'text' && typeof o.text === 'string' && o.text.trim()) {
        list.push({
          kind: 'text',
          text: o.text.trim().slice(0, 150),
          size: num(o.size, 0.03, 0.2, 0.065),
          color: /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : '#ffffff',
          style: ['plain', 'box', 'outline'].includes(o.style) ? o.style : 'plain',
          ...base,
        });
      }
    }
    if (list.length) out.overlays = list;
  }
  return Object.keys(out).length ? out : null;
}

module.exports = function postRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;

  // Publication que le spectateur a le droit de voir (version légère, pour les compteurs)
  async function findVisible(req) {
    const id = intParam(req.params.id);
    const post = id && (await db.get(`SELECT p.id, p.user_id FROM ${VIEWER} CROSS JOIN posts p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND ${VISIBLE_OR_ADMIN}`, req.user?.id || 0, id));
    if (!post) fail(404, 'Vidéo introuvable.');
    return post;
  }

  async function loadVisible(req) {
    const id = intParam(req.params.id);
    const post = id && (await getPost(ctx, id, req.user));
    if (!post) fail(404, 'Cette vidéo n’est pas disponible.');
    return post;
  }

  // Photo envoyée seule (publication « photos » en plusieurs envois : limite de 4,5 Mo par requête)
  r.post('/media', requireAuth, single('image'), async (req, res) => {
    if (!req.file) fail(400, 'Aucune image reçue.');
    const url = await saveImage(ctx, req.file);
    await db.run('UPDATE media SET owner_id = ?, pending = 1 WHERE id = ?', req.user.id, url.split('/').pop().split('.')[0]);
    // Photos jamais publiées : effacées après 24 h, et seules les plus récentes de chaque compte
    // sont gardées (la base ne peut pas être remplie par des envois sans publication)
    // (une photo publiée n'a plus de propriétaire : elle n'est jamais touchée, même publiée par une
    // version précédente encore en service pendant la mise à jour)
    await db.run('DELETE FROM media WHERE pending = 1 AND owner_id IS NOT NULL AND created_at < ?', Date.now() - 24 * 3600 * 1000);
    await db.run(
      `DELETE FROM media WHERE pending = 1 AND owner_id = ? AND id NOT IN
         (SELECT id FROM media WHERE pending = 1 AND owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
      req.user.id, req.user.id, PENDING_PHOTOS,
    );
    res.status(201).json({ url });
  });

  // Images envoyées par ce compte, pas encore utilisées
  async function ownImages(user, urls) {
    const out = [];
    for (const url of urls) {
      const m = typeof url === 'string' && /^\/media\/([a-f0-9]{32})\.(jpg|png|gif|webp)$/.exec(url);
      if (!m) fail(400, 'Photo invalide.');
      const row = await db.get('SELECT owner_id FROM media WHERE id = ?', m[1]);
      if (!row || row.owner_id !== user.id) fail(400, 'Photo introuvable : envoie-la à nouveau.');
      out.push(url);
    }
    return out;
  }

  // Publier : vidéo (envoyée en morceaux auparavant), photos, ou texte sur fond coloré
  r.post('/posts', requireAuth, async (req, res) => {
    const b = req.body || {};
    const body = text(b.body, { field: 'Description', max: 2200 });
    await throttle(ctx, req.user, 'post');
    const images = Array.isArray(b.images) ? await ownImages(req.user, b.images.slice(0, MAX_IMAGES)) : [];
    const video = b.videoId ? await attachVideo(ctx, req.user, b.videoId) : null;
    const bg = !video && !images.length ? (BACKGROUNDS.includes(b.bg) ? b.bg : null) : null;
    if (!video && !images.length && !bg) fail(400, 'Ajoute une vidéo, des photos ou un texte.');
    if (bg && !body) fail(400, 'Écris quelque chose pour ta publication texte.');
    if (video && video.duration > ctx.config.videoMaxSeconds + 1) fail(400, `Vidéo trop longue : ${Math.round(ctx.config.videoMaxSeconds / 60)} min au maximum.`);
    const privacy = PRIVACY.includes(b.privacy) ? b.privacy : 'public';
    const category = CATEGORY_IDS.has(b.category) ? b.category : null;
    const fx = cleanFx(b.fx);
    const flagged = moderate(body, ...(fx?.overlays || []).filter((o) => o.kind === 'text').map((o) => o.text));
    // Photo ou vidéo repérée par le contrôle automatique du téléphone : publiée masquée
    const review = b.review === true && Boolean(video || images.length);

    // Son : un son existant (« Utiliser ce son ») ou le son original de la vidéo
    let soundId = null;
    if (video && b.soundId) {
      const s = await db.get(`SELECT s.id FROM ${VIEWER} CROSS JOIN sounds s WHERE s.id = ? AND s.video_id IS NOT NULL AND ${SOUND_OPEN}`, req.user.id, intParam(b.soundId));
      if (!s) fail(400, 'Ce son n’est plus disponible.');
      soundId = s.id;
    }
    // Duo ou Stitch : la vidéo d'origine doit l'autoriser
    let duetOf = null;
    let stitchOf = null;
    for (const key of ['duetOf', 'stitchOf']) {
      if (!b[key] || !video) continue;
      const src = await getPost(ctx, intParam(b[key]), req.user, { admin: false });
      if (!src?.video) fail(400, 'La vidéo d’origine n’est plus disponible.');
      if (key === 'duetOf' ? !src.allowDuet : !src.allowStitch) fail(403, key === 'duetOf' ? 'Cette vidéo n’autorise pas les Duos.' : 'Cette vidéo n’autorise pas les Stitchs.');
      if (key === 'duetOf') duetOf = src.id;
      else stitchOf = src.id;
    }
    // Réaction à une actualité (« Réagir en vidéo » depuis l'Actu)
    let journalId = null;
    if (b.actuId) {
      const item = await db.get('SELECT id FROM journal_items WHERE id = ?', intParam(b.actuId));
      if (!item) fail(400, 'Cette actualité n’est plus disponible.');
      journalId = item.id;
    }
    // Réponse au Sujet du jour : le sujet doit être ouvert ; une seule réponse par personne (une
    // deuxième publication reste publiée, simplement sans lien avec le sujet)
    let subjectId = null;
    if (b.subjectId) {
      const s = await db.get('SELECT * FROM subjects WHERE id = ?', intParam(b.subjectId));
      if (!s) fail(400, 'Ce sujet n’existe plus.');
      if (!canAnswer(s)) fail(400, Date.now() < s.opens_at ? 'Ce sujet n’est pas encore ouvert.' : 'Ce sujet est terminé : réponds au sujet du jour !');
      const already = await db.get('SELECT 1 AS x FROM posts WHERE subject_id = ? AND user_id = ?', s.id, req.user.id);
      if (!already) subjectId = s.id;
    }
    // Couverture choisie (image envoyée avant)
    let cover = video?.poster || null;
    if (video && b.cover) {
      cover = (await ownImages(req.user, [b.cover]))[0];
      if (video.poster && video.poster !== cover) await deleteUploads(ctx, [video.poster]);
    }

    const now = Date.now();
    const postId = await db.transaction(async (t) => {
      const { lastInsertRowid: id } = await t.run(
        `INSERT INTO posts (user_id, body, image, video_id, created_at, flagged, privacy, allow_comments, allow_duet, allow_stitch, allow_download,
                            category, fx, bg, duet_of, stitch_of, sound_id, journal_id, subject_id, held)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        req.user.id, body, video ? cover : images[0] || null, video?.id || null, now, flagged, privacy,
        flag(b.allowComments) ? 1 : 0, flag(b.allowDuet) ? 1 : 0, flag(b.allowStitch) ? 1 : 0, flag(b.allowDownload) ? 1 : 0,
        category, fx ? JSON.stringify(fx) : null, bg, duetOf, stitchOf, soundId, journalId, subjectId, review ? 1 : 0,
      );
      for (let i = 1; i < images.length; i++) await t.run('INSERT INTO post_media (post_id, url, position) VALUES (?, ?, ?)', id, images[i], i);
      for (const tag of extractTags(body)) await t.run('INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES (?, ?)', id, tag);
      if (video && !soundId) {
        const { lastInsertRowid: sid } = await t.run(
          'INSERT INTO sounds (title, author_id, post_id, video_id, duration, cover, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          `Son original - ${req.user.display_name}`, req.user.id, id, video.id, video.duration, cover, now,
        );
        await t.run('UPDATE posts SET sound_id = ? WHERE id = ?', sid, id);
      }
      const used = [...images, ...(video && cover && cover !== video.poster ? [cover] : [])];
      if (used.length) await t.run(`UPDATE media SET owner_id = NULL, pending = 0 WHERE id IN (${used.map(() => '?').join(',')})`, ...used.map((u) => u.split('/').pop().split('.')[0]));
      return id;
    });
    await autoReport(ctx, 'post', postId, flagged);
    if (review) await imageReport(ctx, postId);
    // Publication masquée : personne n'est prévenu d'un contenu qu'il ne pourrait pas voir
    if (privacy !== 'private' && !review) {
      await notifyMentions(ctx, body, req.user.id, { postId });
      const src = duetOf || stitchOf;
      if (src) {
        const owner = await db.get('SELECT user_id FROM posts WHERE id = ?', src);
        if (owner) await notify(ctx, { userId: owner.user_id, actorId: req.user.id, type: duetOf ? 'duet' : 'stitch', postId });
      }
    }
    res.status(201).json({ post: await getPost(ctx, postId, req.user) });
  });

  r.get('/posts/:id', async (req, res) => {
    res.json({ post: await loadVisible(req) });
  });

  // Modifier : description, confidentialité, autorisations, catégorie
  r.patch('/posts/:id', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (!post.mine) fail(403, 'Seul son auteur peut modifier cette publication.');
    const b = req.body || {};
    const body = b.body !== undefined ? text(b.body, { field: 'Description', max: 2200 }) : post.body;
    if (post.kind === 'text' && !body) fail(400, 'Écris quelque chose pour ta publication texte.');
    const flagged = moderate(body);
    const privacy = b.privacy !== undefined ? (PRIVACY.includes(b.privacy) ? b.privacy : fail(400, 'Confidentialité invalide.')) : post.privacy;
    const category = b.category !== undefined ? (CATEGORY_IDS.has(b.category) ? b.category : null) : post.category;
    const bool = (key, cur) => (b[key] !== undefined ? (flag(b[key]) ? 1 : 0) : cur ? 1 : 0);
    await db.run(
      `UPDATE posts SET body = ?, flagged = ?, privacy = ?, category = ?, allow_comments = ?, allow_duet = ?, allow_stitch = ?, allow_download = ?,
                        edited_at = CASE WHEN body != ? THEN ? ELSE edited_at END WHERE id = ?`,
      body, flagged, privacy, category, bool('allowComments', post.allowComments), bool('allowDuet', post.allowDuet), bool('allowStitch', post.allowStitch),
      bool('allowDownload', post.allowDownload), body, Date.now(), post.id,
    );
    await db.run('DELETE FROM post_tags WHERE post_id = ?', post.id);
    for (const tag of extractTags(body)) await db.run('INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES (?, ?)', post.id, tag);
    await autoReport(ctx, 'post', post.id, flagged);
    res.json({ post: await getPost(ctx, post.id, req.user) });
  });

  r.delete('/posts/:id', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (!post.canDelete) fail(403, 'Tu ne peux pas supprimer cette publication.');
    await deleteUploads(ctx, await deletePost(ctx, post.id));
    res.json({ ok: true });
  });

  // J'aime
  r.post('/posts/:id/like', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (await isBlocked(ctx, req.user.id, post.author.id)) fail(403, 'Action impossible.');
    const { changes } = await db.run('INSERT OR IGNORE INTO likes (user_id, post_id, created_at) VALUES (?, ?, ?)', req.user.id, post.id, Date.now());
    if (changes) {
      await notify(ctx, { userId: post.author.id, actorId: req.user.id, type: 'like', postId: post.id });
      await learn(ctx, req.user.id, post.id, SIGNALS.like);
    }
    const { n } = await db.get('SELECT COUNT(*) AS n FROM likes WHERE post_id = ?', post.id);
    res.json({ liked: true, likeCount: n });
  });

  r.delete('/posts/:id/like', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    const { changes } = await db.run('DELETE FROM likes WHERE user_id = ? AND post_id = ?', req.user.id, post.id);
    if (changes) {
      await retractNotification(ctx, { userId: post.author.id, actorId: req.user.id, type: 'like', postId: post.id });
      await learn(ctx, req.user.id, post.id, SIGNALS.unlike);
    }
    const { n } = await db.get('SELECT COUNT(*) AS n FROM likes WHERE post_id = ?', post.id);
    res.json({ liked: false, likeCount: n });
  });

  // Favoris
  r.post('/posts/:id/favorite', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    const { changes } = await db.run('INSERT OR IGNORE INTO bookmarks (user_id, post_id, created_at) VALUES (?, ?, ?)', req.user.id, post.id, Date.now());
    if (changes) {
      await notify(ctx, { userId: post.author.id, actorId: req.user.id, type: 'favorite', postId: post.id });
      await learn(ctx, req.user.id, post.id, SIGNALS.favorite);
    }
    const { n } = await db.get('SELECT COUNT(*) AS n FROM bookmarks WHERE post_id = ?', post.id);
    res.json({ saved: true, saveCount: n });
  });

  r.delete('/posts/:id/favorite', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    await db.run('DELETE FROM bookmarks WHERE user_id = ? AND post_id = ?', req.user.id, post.id);
    await retractNotification(ctx, { userId: post.author.id, actorId: req.user.id, type: 'favorite', postId: post.id });
    const { n } = await db.get('SELECT COUNT(*) AS n FROM bookmarks WHERE post_id = ?', post.id);
    res.json({ saved: false, saveCount: n });
  });

  // Republier (visible dans « Abonnements » de ses abonnés et sur son profil)
  r.post('/posts/:id/repost', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (post.mine) fail(400, 'Tu ne peux pas republier ta propre vidéo.');
    if (post.privacy !== 'public' || post.author.private) fail(403, 'Cette vidéo ne peut pas être republiée.');
    const { changes } = await db.run('INSERT OR IGNORE INTO reposts (user_id, post_id, created_at) VALUES (?, ?, ?)', req.user.id, post.id, Date.now());
    if (changes) {
      await notify(ctx, { userId: post.author.id, actorId: req.user.id, type: 'repost', postId: post.id });
      await learn(ctx, req.user.id, post.id, SIGNALS.repost);
    }
    const { n } = await db.get('SELECT COUNT(*) AS n FROM reposts WHERE post_id = ?', post.id);
    res.json({ reposted: true, repostCount: n });
  });

  r.delete('/posts/:id/repost', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    await db.run('DELETE FROM reposts WHERE user_id = ? AND post_id = ?', req.user.id, post.id);
    await retractNotification(ctx, { userId: post.author.id, actorId: req.user.id, type: 'repost', postId: post.id });
    const { n } = await db.get('SELECT COUNT(*) AS n FROM reposts WHERE post_id = ?', post.id);
    res.json({ reposted: false, repostCount: n });
  });

  // Une lecture (comptée après une seconde à l'écran ; chaque nouvelle lecture compte, comme une vue)
  r.post('/posts/:id/view', async (req, res) => {
    const { id } = await findVisible(req);
    const now = Date.now();
    let counted;
    if (req.user) {
      const prev = await db.get('SELECT last_play_at FROM video_views WHERE post_id = ? AND user_id = ?', id, req.user.id);
      counted = !prev || !prev.last_play_at || now - prev.last_play_at >= PLAY_GAP;
      if (counted) {
        await db.run(
          `INSERT INTO video_views (post_id, user_id, created_at, plays, updated_at, last_play_at) VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT(post_id, user_id) DO UPDATE SET plays = plays + 1, updated_at = excluded.updated_at, last_play_at = excluded.last_play_at`,
          id, req.user.id, now, now, now,
        );
      }
    } else {
      counted = guestOnce(req, `v${id}`, PLAY_GAP);
      if (counted) await db.run('UPDATE posts SET guest_views = guest_views + 1 WHERE id = ?', id);
    }
    if (counted) {
      await db.run(
        'INSERT INTO view_days (post_id, day, plays) VALUES (?, ?, 1) ON CONFLICT(post_id, day) DO UPDATE SET plays = plays + 1',
        id, dayOf(now),
      );
    }
    const { views } = await db.get('SELECT n_plays + guest_views AS views FROM posts WHERE id = ?', id);
    res.json({ views });
  });

  // Temps regardé en quittant une vidéo : nourrit l'algorithme et les statistiques du créateur.
  // Les lectures, elles, ne sont comptées que par /view (l'application l'appelle aussi à chaque
  // relecture) : un passage de moins d'une seconde n'est pas une vue
  r.post('/posts/:id/watch', async (req, res) => {
    const post = await findVisible(req);
    const { id } = post;
    let ms = Math.round(num(req.body?.ms, 0, 10 * 60 * 1000, 0));
    const ratio = num(req.body?.ratio, 0, 1, 0);
    let loops = Math.round(num(req.body?.loops, 0, 20, 0));
    const now = Date.now();
    // Son propre temps de visionnage ne compte pas dans ses statistiques de créateur
    if (req.user && req.user.id === post.user_id) return res.json({ ok: true });
    // Temps compté : jamais plus que le temps écoulé depuis la lecture ou le dernier relevé (une
    // minute au plus sans lecture connue) ; sans compte, d'après les passages de la même adresse
    let since;
    if (req.user) {
      const prev = await db.get('SELECT last_play_at, last_watch_at FROM video_views WHERE post_id = ? AND user_id = ?', id, req.user.id);
      since = Math.max(prev?.last_play_at || 0, prev?.last_watch_at || 0);
    } else {
      since = guestLast(req, `v${id}`, `w${id}`);
      guestMark(req, `w${id}`, now);
    }
    ms = since ? Math.min(ms, Math.max(0, now - since)) : Math.min(ms, 60e3);
    loops = Math.min(loops, Math.floor(ms / 2000));
    if (ms > 0) {
      await db.run('INSERT INTO view_days (post_id, day, watch_ms) VALUES (?, ?, ?) ON CONFLICT(post_id, day) DO UPDATE SET watch_ms = watch_ms + excluded.watch_ms', id, dayOf(now), ms);
    }
    if (req.user) {
      await db.run(
        `INSERT INTO video_views (post_id, user_id, created_at, plays, watch_ms, ratio, updated_at, last_watch_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(post_id, user_id) DO UPDATE SET watch_ms = watch_ms + excluded.watch_ms, ratio = MAX(ratio, excluded.ratio),
           updated_at = excluded.updated_at, last_watch_at = excluded.last_watch_at`,
        id, req.user.id, now, ms, Math.min(1, ratio + loops), now, now,
      );
      if (loops > 0 || ratio >= 0.9) await learn(ctx, req.user.id, id, SIGNALS.completed + Math.min(3, loops) * 0.5);
      else if (ratio >= 0.5) await learn(ctx, req.user.id, id, SIGNALS.half);
      else if (ms < 1500 && ratio < 0.15) await learn(ctx, req.user.id, id, SIGNALS.skipped);
    }
    res.json({ ok: true });
  });

  // Partage (lien copié, application, message) : compté
  r.post('/posts/:id/share', async (req, res) => {
    const post = await loadVisible(req);
    // Un partage compté par personne et par vidéo (sans compte : une fois par adresse toutes les 10 min)
    const counted = req.user
      ? (await db.run('INSERT OR IGNORE INTO post_shares (post_id, user_id, created_at) VALUES (?, ?, ?)', post.id, req.user.id, Date.now())).changes > 0
      : guestOnce(req, `s${post.id}`, 10 * 60e3);
    if (counted) {
      await db.run('UPDATE posts SET share_count = share_count + 1 WHERE id = ?', post.id);
      if (req.user) await learn(ctx, req.user.id, post.id, SIGNALS.share);
    }
    res.json({ shareCount: post.shareCount + (counted ? 1 : 0) });
  });

  // « Pas intéressé » (ou masquer tout ce créateur)
  r.post('/posts/:id/not-interested', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    const author = flag(req.body?.author, false);
    await db.run(
      'INSERT OR IGNORE INTO not_interested (user_id, post_id, author_id, created_at) VALUES (?, ?, ?, ?)',
      req.user.id, author ? 0 : post.id, post.author.id, Date.now(),
    );
    await learn(ctx, req.user.id, post.id, author ? SIGNALS.notInterested * 1.5 : SIGNALS.notInterested);
    res.json({ ok: true });
  });

  // Épingler en haut de son profil (3 au plus)
  r.post('/posts/:id/pin', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (!post.mine) fail(403, 'Tu ne peux épingler que tes propres vidéos.');
    const { n } = await db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND pinned_at IS NOT NULL AND id != ?', req.user.id, post.id);
    if (n >= 3) fail(409, 'Tu peux épingler 3 publications au maximum. Désépingles-en une d’abord.');
    await db.run('UPDATE posts SET pinned_at = ? WHERE id = ?', Date.now(), post.id);
    res.json({ pinned: true });
  });

  r.delete('/posts/:id/pin', requireAuth, async (req, res) => {
    const post = await loadVisible(req);
    if (!post.mine) fail(403, 'Action impossible.');
    await db.run('UPDATE posts SET pinned_at = NULL WHERE id = ?', post.id);
    res.json({ pinned: false });
  });

  return r;
};

module.exports.cleanFx = cleanFx;
module.exports.FILTERS = FILTERS;
module.exports.BACKGROUNDS = BACKGROUNDS;

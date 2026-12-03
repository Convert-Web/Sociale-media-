'use strict';
const { detectLang } = require('../translate');
const express = require('express');
const { requireAuth } = require('../auth');
const { fail, text, intParam } = require('../http');
const { throttle } = require('../antispam');
const { authorOf, counters, pushCounters, isBlocked, areFriends, flaggedLabels, getPost, prefs, onlineSet, touchPresence, isTyping, freshSince, unreadTotal, absoluteUrl, streaksFor } = require('../social');
const { moderate, autoReport } = require('../contentFilter');
const { sendPush } = require('../push');
const { attachVideo } = require('./videos');
const V = require('../videos');
const { celebrate } = require('../flames');

const HIDDEN = 'Message masqué : contenu potentiellement offensant';

module.exports = function messageRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;
  r.use(['/conversations', '/counters', '/stream', '/share'], requireAuth);

  // Aperçus des vidéos partagées dans une liste de messages
  async function previews(rows, viewer) {
    const ids = [...new Set(rows.map((m) => m.post_id).filter(Boolean))];
    const map = new Map();
    for (const id of ids) {
      const p = await getPost(ctx, id, viewer, { admin: false });
      map.set(id, p ? { id: p.id, kind: p.kind, image: p.video?.poster || p.images[0] || null, body: p.body.slice(0, 80), author: { username: p.author.username, displayName: p.author.displayName, avatar: p.author.avatar } } : { id, unavailable: true });
    }
    return map;
  }

  // Vidéos envoyées en message : adresses réservées aux deux personnes (/media/dm)
  async function videoInfos(rows) {
    const ids = [...new Set(rows.map((m) => m.video_id).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    const list = await db.all(`SELECT id, mime, width, height, duration, size, poster FROM videos WHERE complete = 1 AND id IN (${ids.map(() => '?').join(',')})`, ...ids);
    for (const v of list) {
      map.set(v.id, {
        id: v.id,
        url: V.dmVideoUrl(v.id, V.TYPES[v.mime] || 'mp4'),
        poster: v.poster ? V.dmPosterUrl(v.id) : null,
        width: v.width,
        height: v.height,
        duration: v.duration,
        size: v.size,
      });
    }
    return map;
  }

  const serializeMessage = (m, posts, videos) => ({
    id: m.id,
    body: m.body,
    lang: detectLang(m.body),
    createdAt: m.created_at,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    readAt: m.read_at,
    post: m.post_id ? posts?.get(m.post_id) || { id: m.post_id, unavailable: true } : null,
    video: m.video_id ? videos?.get(m.video_id) || { unavailable: true } : null,
    // Filtre automatique : message masqué chez le destinataire derrière un avertissement
    flagged: flaggedLabels(m.flagged),
  });

  const findUser = async (username) => {
    const u = typeof username === 'string' && (await db.get('SELECT * FROM users WHERE username = ? AND banned_at IS NULL AND is_bot = 0', username));
    if (!u) fail(404, 'Ce compte est introuvable.');
    return u;
  };

  // Le destinataire accepte-t-il les messages de ce compte ? (réglage « Qui peut t'envoyer des messages »)
  async function canMessage(me, other) {
    if (await isBlocked(ctx, me.id, other.id)) return 'Tu ne peux pas écrire à ce compte.';
    const replied = await db.get('SELECT 1 FROM messages WHERE sender_id = ? AND recipient_id = ? LIMIT 1', other.id, me.id);
    if (replied) return null;
    if (other.dm_policy === 'none') return 'Ce compte ne reçoit pas de messages.';
    if (other.dm_policy === 'friends' && !(await areFriends(ctx, me.id, other.id))) return 'Ce compte ne reçoit des messages que de ses amis (abonnements réciproques).';
    return null;
  }

  async function send(req, other, body, postId, videoId = null) {
    if (other.id === req.user.id) fail(400, 'Tu ne peux pas t’écrire à toi-même.');
    const refused = await canMessage(req.user, other);
    if (refused) fail(403, refused, 'DM_REFUSED');
    await throttle(ctx, req.user, 'message');
    const flagged = body ? moderate(body) : null;
    const { lastInsertRowid } = await db.run(
      'INSERT INTO messages (sender_id, recipient_id, body, flagged, post_id, video_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      req.user.id, other.id, body, flagged, postId, videoId, Date.now(),
    );
    await autoReport(ctx, 'message', lastInsertRowid, flagged);
    const row = await db.get('SELECT * FROM messages WHERE id = ?', lastInsertRowid);
    const message = serializeMessage(row, await previews([row], req.user), await videoInfos([row]));
    const from = authorOf({ ...req.user, user_id: req.user.id });
    ctx.hub.send(other.id, 'message', { message, from });
    ctx.hub.send(req.user.id, 'message', { message, from, echo: true });
    await pushCounters(ctx, other.id);
    if (prefs(other).messages) {
      await sendPush(ctx, other.id, {
        title: req.user.display_name,
        body: flagged ? HIDDEN : videoId && !body ? 't’a envoyé une vidéo 🎥' : postId && !body ? 'a partagé une publication avec toi' : body.length > 140 ? `${body.slice(0, 137)}…` : body,
        icon: absoluteUrl(ctx, req.user.avatar),
        url: `/messages/${req.user.username}`,
        // Les messages d'une même personne se regroupent (« 3 nouveaux messages », voir sw.js)
        tag: `dm-${req.user.id}`,
        kind: 'dm',
        actor: req.user.display_name,
        mid: Number(lastInsertRowid),
        count: await unreadTotal(ctx, other.id),
      });
    }
    return message;
  }

  r.get('/conversations', async (req, res) => {
    const me = req.user.id;
    const rows = await db.all(
      `WITH conv AS (
         SELECT CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END AS other_id, MAX(id) AS last_id
         FROM messages WHERE sender_id = ? OR recipient_id = ?
         GROUP BY other_id
       )
       SELECT conv.other_id AS user_id, u.username, u.display_name, u.avatar, u.verified_at,
              m.body, m.created_at, m.sender_id, m.flagged, m.post_id, m.video_id, m.read_at,
              (SELECT COUNT(*) FROM messages x WHERE x.sender_id = conv.other_id AND x.recipient_id = ? AND x.read_at IS NULL) AS unread
       FROM conv
       JOIN messages m ON m.id = conv.last_id
       JOIN users u ON u.id = conv.other_id
       WHERE u.banned_at IS NULL AND conv.other_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)
       ORDER BY conv.last_id DESC LIMIT 100`,
      me, me, me, me, me, me,
    );
    const online = await onlineSet(ctx, rows.map((row) => row.user_id));
    const streaks = await streaksFor(ctx, me, rows.map((row) => row.user_id));
    res.json({
      conversations: rows.map((row) => ({
        user: { ...authorOf(row), online: online.has(row.user_id) },
        streak: streaks.get(row.user_id) || null,
        lastMessage: {
          // Publication partagée sans texte : le client écrit « Tu as partagé… » ou « A partagé… »
          body: row.flagged && row.sender_id !== me ? HIDDEN : row.body || '',
          createdAt: row.created_at,
          fromMe: row.sender_id === me,
          seen: Boolean(row.read_at),
          post: Boolean(row.post_id),
          video: Boolean(row.video_id),
        },
        unread: row.unread,
      })),
    });
  });

  r.get('/conversations/:username', async (req, res) => {
    const other = await findUser(req.params.username);
    const me = req.user.id;
    await touchPresence(ctx, me);
    const before = intParam(req.query.before);
    const after = intParam(req.query.after);
    const limit = 50;
    // « after » : uniquement les messages arrivés depuis (rafraîchissement régulier)
    const rows = after
      ? (
          await db.all(
            `SELECT * FROM messages WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)) AND id > ?
             ORDER BY id ASC LIMIT 200`,
            me, other.id, other.id, me, after,
          )
        ).reverse()
      : await db.all(
          `SELECT * FROM messages WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)) AND (? IS NULL OR id < ?)
           ORDER BY id DESC LIMIT ?`,
          me, other.id, other.id, me, before, before, limit,
        );
    const { changes } = await db.run('UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL', Date.now(), other.id, me);
    if (changes) {
      await pushCounters(ctx, me);
      ctx.hub.send(other.id, 'read', { by: me });
    }
    const { seen } = await db.get('SELECT COALESCE(MAX(id), 0) AS seen FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NOT NULL', me, other.id);
    const posts = await previews(rows, req.user);
    const videos = await videoInfos(rows);
    // En tête d'une conversation : qui est la personne (abonnés, relation)
    const rel = before || after
      ? null
      : await db.get(
          `SELECT (SELECT COUNT(*) FROM follows WHERE followee_id = ?) AS followers,
                  EXISTS(SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?) AS following,
                  EXISTS(SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?) AS followed_by`,
          other.id, me, other.id, other.id, me,
        );
    // Flamme (🔥) : à l'ouverture de la conversation, et quand de nouveaux messages arrivent ;
    // félicitations (palier, flamme rallumée) une seule fois chacune
    const wantFlame = !before && !(after && !rows.length);
    const streak = wantFlame ? (await streaksFor(ctx, me, [other.id])).get(other.id) || null : undefined;
    const celebration = streak ? await celebrate(ctx, me, other.id, streak) : null;
    const blockedByMe = Boolean(await db.get('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?', me, other.id));
    const blockedMe = Boolean(await db.get('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?', other.id, me));
    const online = !blockedMe && (await onlineSet(ctx, [other.id])).has(other.id);
    res.json({
      user: {
        ...authorOf({ ...other, user_id: other.id }),
        online,
        ...(rel ? { followers: rel.followers, isFollowing: !!rel.following, followsMe: !!rel.followed_by } : {}),
      },
      messages: rows.reverse().map((m) => serializeMessage(m, posts, videos)),
      hasMore: !after && rows.length === limit,
      seenUpTo: seen,
      // Sans connexion permanente, « écrit… » arrive avec la relecture régulière
      typing: !blockedByMe && !blockedMe && (await isTyping(ctx, other.id, me)),
      blocked: blockedByMe || blockedMe,
      streak,
      celebration,
      blockedByMe,
      blockedMe,
      refused: await canMessage(req.user, other),
    });
  });

  r.post('/conversations/:username', async (req, res) => {
    const other = await findUser(req.params.username);
    const body = text(req.body?.body, { field: 'Message', max: 2000 });
    let postId = null;
    if (req.body?.postId) {
      const p = await getPost(ctx, intParam(req.body.postId), req.user, { admin: false });
      if (!p) fail(404, 'Cette vidéo n’est pas disponible.');
      postId = p.id;
    }
    // Vidéo filmée ou choisie sur le téléphone, envoyée d'abord en morceaux (/api/videos)
    let videoId = null;
    if (req.body?.videoId) {
      if (postId) fail(400, 'Une vidéo à la fois.');
      const video = typeof req.body.videoId === 'string' ? await attachVideo(ctx, req.user, req.body.videoId) : null;
      if (!video) fail(400, 'La vidéo n’a pas été entièrement envoyée. Réessaie.');
      videoId = video.id;
    }
    if (!body && !postId && !videoId) fail(400, 'Écris un message.');
    const message = await send(req, other, body, postId, videoId);
    // Flamme à jour (une vidéo peut la booster ou la rallumer) : affichée aussitôt, avec les félicitations
    const streak = (await streaksFor(ctx, req.user.id, [other.id])).get(other.id) || null;
    const celebration = streak ? await celebrate(ctx, req.user.id, other.id, streak) : null;
    res.status(201).json({ message, streak, celebration });
  });

  r.post('/conversations/:username/read', async (req, res) => {
    const other = await findUser(req.params.username);
    const { changes } = await db.run('UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL', Date.now(), other.id, req.user.id);
    if (changes) ctx.hub.send(other.id, 'read', { by: req.user.id });
    res.json({ counters: await counters(ctx, req.user.id) });
  });

  // « Écrit… » : signal envoyé à l'autre personne si elle est connectée
  r.post('/conversations/:username/typing', async (req, res) => {
    const other = await findUser(req.params.username);
    if (!(await isBlocked(ctx, req.user.id, other.id))) {
      ctx.hub.send(other.id, 'typing', { from: req.user.id });
      await touchPresence(ctx, req.user.id, other.id);
    }
    res.json({ ok: true });
  });

  // Partager une vidéo en message à plusieurs personnes
  r.post('/share/dm', async (req, res) => {
    const p = await getPost(ctx, intParam(req.body?.postId), req.user, { admin: false });
    if (!p) fail(404, 'Cette vidéo n’est pas disponible.');
    const names = Array.isArray(req.body?.usernames) ? [...new Set(req.body.usernames.map(String))].slice(0, 20) : [];
    if (!names.length) fail(400, 'Choisis au moins une personne.');
    const body = text(req.body?.body, { field: 'Message', max: 500 });
    const sent = [];
    const errors = [];
    for (const name of names) {
      try {
        const other = await findUser(name);
        await send(req, other, body, p.id);
        sent.push(name);
      } catch (err) {
        errors.push({ username: name, error: err.message });
      }
    }
    if (sent.length) await db.run('UPDATE posts SET share_count = share_count + ? WHERE id = ?', sent.length, p.id);
    res.json({ sent, errors });
  });

  // Destinataires proposés dans la feuille de partage : conversations récentes, puis amis
  r.get('/share/targets', async (req, res) => {
    const me = req.user.id;
    const rows = await db.all(
      `SELECT u.id AS user_id, u.username, u.display_name, u.avatar, u.verified_at, MAX(x.at) AS at FROM (
         SELECT CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END AS uid, MAX(id) * 1.0 + 1e13 AS at
         FROM messages WHERE sender_id = ? OR recipient_id = ? GROUP BY uid
         UNION ALL
         SELECT a.followee_id AS uid, a.created_at AS at FROM follows a JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = a.follower_id WHERE a.follower_id = ?
       ) x JOIN users u ON u.id = x.uid
       WHERE u.banned_at IS NULL AND u.id != ? AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)
       GROUP BY u.id ORDER BY at DESC LIMIT 24`,
      me, me, me, me, me, me, me,
    );
    res.json({ users: rows.map((row) => authorOf(row)) });
  });

  // Compteurs ; avec les repères n et m (dernière notification et dernier message déjà vus par
  // l'application), ce qui vient d'arriver, pour la bannière et le son dans l'application
  r.get('/counters', async (req, res) => {
    await touchPresence(ctx, req.user.id);
    const c = await counters(ctx, req.user.id);
    if (req.query.n === undefined && req.query.m === undefined) return res.json(c);
    const since = (v) => (v === undefined || v === '' ? null : Math.max(0, Number.parseInt(v, 10) || 0));
    res.json({ ...c, fresh: await freshSince(ctx, req.user.id, { n: since(req.query.n), m: since(req.query.m) }) });
  });

  // Flux temps réel (Server-Sent Events)
  r.get('/stream', async (req, res) => {
    ctx.hub.attach(req.user.id, req, res);
    ctx.hub.send(req.user.id, 'counters', await counters(ctx, req.user.id));
  });

  return r;
};

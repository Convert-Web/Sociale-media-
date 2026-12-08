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
const { visibleStory } = require('./stories');
const V = require('../videos');
const { deleteUpload } = require('../uploads');
const { celebrate } = require('../flames');

const { HIDDEN, REACTIONS, placeholders, postPreviews, videoInfos } = require('../chat');
const G = require('../groups');
// Photo envoyée en message : servie aux deux personnes seulement (/media/dm/m/…)
const dmImageUrl = (messageId, path) => `/media/dm/m/${messageId}.${String(path).split('.').pop()}`;

module.exports = function messageRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;
  r.use(['/conversations', '/counters', '/stream', '/realtime', '/share', '/messages'], requireAuth);
  r.use('/stories/:id/reply', requireAuth);

  // Stories auxquelles des messages répondent : miniature tant que la story est en ligne
  async function storyInfos(rows) {
    const ids = [...new Set(rows.map((m) => m.story_id).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    const now = Date.now();
    for (const s of await db.all(`SELECT id, user_id, media, video_id, expires_at FROM stories WHERE id IN (${placeholders(ids)})`, ...ids)) {
      map.set(s.id, s.expires_at > now ? { id: s.id, ownerId: s.user_id, image: s.media || null, video: Boolean(s.video_id) } : { id: s.id, ownerId: s.user_id, expired: true });
    }
    return map;
  }

  // Messages cités (réponse à un message) : un extrait, ou « message retiré »
  async function quotes(rows, viewerId) {
    const ids = [...new Set(rows.map((m) => m.reply_to).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    for (const q of await db.all(`SELECT id, sender_id, body, flagged, post_id, video_id, image, story_id, deleted_at FROM messages WHERE id IN (${placeholders(ids)})`, ...ids)) {
      const kind = q.deleted_at ? 'deleted' : q.video_id ? 'video' : q.image ? 'photo' : q.post_id && !q.body ? 'post' : 'text';
      map.set(q.id, {
        id: q.id,
        senderId: q.sender_id,
        kind,
        body: q.deleted_at ? '' : q.flagged && q.sender_id !== viewerId ? HIDDEN : String(q.body || '').slice(0, 160),
      });
    }
    return map;
  }

  async function reactionsFor(rows) {
    const ids = rows.map((m) => m.id);
    const map = new Map();
    if (!ids.length) return map;
    for (const x of await db.all(`SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id IN (${placeholders(ids)}) ORDER BY created_at`, ...ids)) {
      if (!map.has(x.message_id)) map.set(x.message_id, []);
      map.get(x.message_id).push({ userId: x.user_id, emoji: x.emoji });
    }
    return map;
  }

  const serializeMessage = (m, extra = {}) => {
    const gone = Boolean(m.deleted_at);
    return {
      id: m.id,
      body: gone ? '' : m.body,
      lang: gone ? null : detectLang(m.body),
      createdAt: m.created_at,
      senderId: m.sender_id,
      recipientId: m.recipient_id,
      readAt: m.read_at,
      // Retiré pour tout le monde par son auteur : plus rien du contenu
      deleted: gone,
      post: !gone && m.post_id ? extra.posts?.get(m.post_id) || { id: m.post_id, unavailable: true } : null,
      video: !gone && m.video_id ? extra.videos?.get(m.video_id) || { unavailable: true } : null,
      image: !gone && m.image ? { url: dmImageUrl(m.id, m.image), ratio: m.image_ratio || null } : null,
      story: !gone && m.story_id ? extra.stories?.get(m.story_id) || { id: m.story_id, expired: true } : null,
      replyTo: !gone && m.reply_to ? extra.quotes?.get(m.reply_to) || { id: m.reply_to, kind: 'deleted', body: '' } : null,
      reactions: gone ? [] : extra.reactions?.get(m.id) || [],
      // Filtre automatique : message masqué chez le destinataire derrière un avertissement
      flagged: gone ? null : flaggedLabels(m.flagged),
    };
  };

  // Messages prêts à envoyer à l'application (aperçus, vidéos, stories, citations, réactions)
  async function hydrate(rows, viewer) {
    const extra = {
      posts: await postPreviews(ctx, rows, viewer),
      videos: await videoInfos(ctx, rows),
      stories: await storyInfos(rows),
      quotes: await quotes(rows, viewer.id),
      reactions: await reactionsFor(rows),
    };
    return rows.map((m) => serializeMessage(m, extra));
  }

  // Message d'une conversation dont ce compte fait partie (sinon 404)
  async function ownMessage(req) {
    const id = intParam(req.params.id);
    const m = id && (await db.get('SELECT * FROM messages WHERE id = ? AND (sender_id = ? OR recipient_id = ?)', id, req.user.id, req.user.id));
    if (!m) fail(404, 'Ce message n’existe plus.');
    return m;
  }

  // Réaction ou retrait : les deux personnes voient le message à jour (temps réel, ou relecture)
  async function broadcastUpdate(m, viewer) {
    const row = await db.get('SELECT * FROM messages WHERE id = ?', m.id);
    const [message] = await hydrate([row], viewer);
    ctx.hub.send(m.sender_id, 'msgupdate', { message });
    ctx.hub.send(m.recipient_id, 'msgupdate', { message });
    return message;
  }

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

  // Envoi d'un message : texte, publication partagée, vidéo, photo, réponse à une story ou à un message
  async function send(req, other, { body = '', postId = null, videoId = null, image = null, imageRatio = null, storyId = null, replyTo = null } = {}) {
    if (other.id === req.user.id) fail(400, 'Tu ne peux pas t’écrire à toi-même.');
    const refused = await canMessage(req.user, other);
    if (refused) fail(403, refused, 'DM_REFUSED');
    await throttle(ctx, req.user, 'message');
    const flagged = body ? moderate(body) : null;
    const { lastInsertRowid } = await db.run(
      `INSERT INTO messages (sender_id, recipient_id, body, flagged, post_id, video_id, image, image_ratio, story_id, reply_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      req.user.id, other.id, body, flagged, postId, videoId, image, imageRatio, storyId, replyTo, Date.now(),
    );
    await autoReport(ctx, 'message', lastInsertRowid, flagged);
    const row = await db.get('SELECT * FROM messages WHERE id = ?', lastInsertRowid);
    const [message] = await hydrate([row], req.user);
    const from = authorOf({ ...req.user, user_id: req.user.id });
    ctx.hub.send(other.id, 'message', { message, from });
    ctx.hub.send(req.user.id, 'message', { message, from, echo: true });
    await pushCounters(ctx, other.id);
    if (prefs(other).messages) {
      const clip = (t) => (t.length > 140 ? `${t.slice(0, 137)}…` : t);
      await sendPush(ctx, other.id, {
        title: req.user.display_name,
        body: flagged
          ? HIDDEN
          : storyId
            ? clip(`a répondu à ta story : ${body}`)
            : videoId && !body
              ? 't’a envoyé une vidéo 🎥'
              : image && !body
                ? 't’a envoyé une photo 📷'
                : postId && !body
                  ? 'a partagé une publication avec toi'
                  : clip(body),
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
              m.body, m.created_at, m.sender_id, m.flagged, m.post_id, m.video_id, m.image, m.story_id, m.deleted_at, m.read_at,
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
      // Groupes (le groupe « Tout le monde » d'abord), puis les conversations privées
      groups: await G.groupList(ctx, req.user),
      conversations: rows.map((row) => ({
        user: { ...authorOf(row), online: online.has(row.user_id) },
        streak: streaks.get(row.user_id) || null,
        lastMessage: {
          // Publication partagée sans texte : le client écrit « Tu as partagé… » ou « A partagé… »
          body: row.deleted_at ? '' : row.flagged && row.sender_id !== me ? HIDDEN : row.body || '',
          createdAt: row.created_at,
          fromMe: row.sender_id === me,
          seen: Boolean(row.read_at),
          post: !row.deleted_at && Boolean(row.post_id),
          video: !row.deleted_at && Boolean(row.video_id),
          image: !row.deleted_at && Boolean(row.image),
          story: !row.deleted_at && Boolean(row.story_id),
          deleted: Boolean(row.deleted_at),
        },
        unread: row.unread,
      })),
    });
  });

  r.get('/conversations/:username', async (req, res) => {
    const other = await findUser(req.params.username);
    const me = req.user.id;
    // « peek » : lecture d'avance par l'application (conversation pas encore ouverte). Rien n'est
    // marqué comme lu, la présence n'est pas touchée et les félicitations restent à montrer.
    const peek = req.query.peek === '1';
    // « open » : ouverture d'une conversation affichée d'avance : flamme et félicitations aussi
    // quand aucun nouveau message n'est arrivé depuis la lecture d'avance
    const opening = req.query.open === '1';
    if (!peek) await touchPresence(ctx, me);
    const before = intParam(req.query.before);
    const after = intParam(req.query.after);
    const since = intParam(req.query.since);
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
    const { changes } = peek
      ? { changes: 0 }
      : await db.run('UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL', Date.now(), other.id, me);
    if (changes) {
      await pushCounters(ctx, me);
      ctx.hub.send(other.id, 'read', { by: me });
    }
    const { seen } = await db.get('SELECT COALESCE(MAX(id), 0) AS seen FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NOT NULL AND deleted_at IS NULL', me, other.id);
    // Messages déjà affichés qui ont changé depuis (réaction, retrait pour tous)
    const changedRows = since
      ? await db.all(
          `SELECT * FROM messages WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)) AND updated_at > ?
           ORDER BY updated_at ASC LIMIT 200`,
          me, other.id, other.id, me, since,
        )
      : [];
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
    const wantFlame = !before && !(after && !rows.length && !opening);
    const streak = wantFlame ? (await streaksFor(ctx, me, [other.id])).get(other.id) || null : undefined;
    const celebration = streak && !peek ? await celebrate(ctx, me, other.id, streak) : null;
    const blockedByMe = Boolean(await db.get('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?', me, other.id));
    const blockedMe = Boolean(await db.get('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?', other.id, me));
    const online = !blockedMe && (await onlineSet(ctx, [other.id])).has(other.id);
    res.json({
      user: {
        ...authorOf({ ...other, user_id: other.id }),
        online,
        ...(rel ? { followers: rel.followers, isFollowing: !!rel.following, followsMe: !!rel.followed_by } : {}),
      },
      messages: await hydrate(rows.reverse(), req.user),
      changed: since ? await hydrate(changedRows, req.user) : undefined,
      now: Date.now(),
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
    // Photo envoyée d'abord (/api/media) : réservée ensuite à cette conversation
    let image = null;
    let imageRatio = null;
    if (req.body?.image) {
      if (postId || videoId) fail(400, 'Une photo ou une vidéo à la fois.');
      const m = typeof req.body.image === 'string' && /^\/media\/([a-f0-9]{32})\.(jpg|png|gif|webp)$/.exec(req.body.image);
      const row = m && (await db.get('SELECT id, owner_id FROM media WHERE id = ?', m[1]));
      if (!row || row.owner_id !== req.user.id) fail(400, 'La photo n’a pas été entièrement envoyée. Réessaie.');
      image = req.body.image;
      const ratio = Number(req.body.ratio);
      imageRatio = Number.isFinite(ratio) && ratio > 0.2 && ratio < 5 ? Math.round(ratio * 1000) / 1000 : null;
    }
    // Réponse à un message précis de cette conversation
    let replyTo = null;
    if (req.body?.replyTo) {
      const q = await db.get(
        'SELECT id FROM messages WHERE id = ? AND deleted_at IS NULL AND ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))',
        intParam(req.body.replyTo), req.user.id, other.id, other.id, req.user.id,
      );
      if (!q) fail(400, 'Ce message n’existe plus.');
      replyTo = q.id;
    }
    if (!body && !postId && !videoId && !image) fail(400, 'Écris un message.');
    const message = await send(req, other, { body, postId, videoId, image, imageRatio, replyTo });
    if (image) {
      const id = image.split('/').pop().split('.')[0];
      await db.run('UPDATE media SET owner_id = NULL, pending = 0, private = 1 WHERE id = ?', id);
      ctx.mediaCache?.delete(id);
    }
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

  // Réagir à un message (une réaction par personne ; la même une seconde fois la retire)
  r.post('/messages/:id/react', async (req, res) => {
    const m = await ownMessage(req);
    if (m.deleted_at) fail(400, 'Ce message a été retiré.');
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji : '';
    if (!REACTIONS.includes(emoji)) fail(400, 'Réaction inconnue.');
    const otherId = m.sender_id === req.user.id ? m.recipient_id : m.sender_id;
    if (await isBlocked(ctx, req.user.id, otherId)) fail(403, 'Tu ne peux plus réagir dans cette conversation.');
    const now = Date.now();
    await db.run(
      `INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
      m.id, req.user.id, emoji, now,
    );
    await db.run('UPDATE messages SET updated_at = ? WHERE id = ?', now, m.id);
    res.json({ message: await broadcastUpdate(m, req.user) });
  });

  r.delete('/messages/:id/react', async (req, res) => {
    const m = await ownMessage(req);
    const { changes } = await db.run('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?', m.id, req.user.id);
    if (changes) await db.run('UPDATE messages SET updated_at = ? WHERE id = ?', Date.now(), m.id);
    res.json({ message: changes ? await broadcastUpdate(m, req.user) : (await hydrate([m], req.user))[0] });
  });

  // Retirer pour tout le monde (son propre message) : le contenu est effacé, il reste « Message retiré »
  r.delete('/messages/:id', async (req, res) => {
    const m = await ownMessage(req);
    if (m.sender_id !== req.user.id) fail(403, 'Tu ne peux retirer que tes propres messages.');
    if (!m.deleted_at) {
      const now = Date.now();
      await db.run(
        `UPDATE messages SET deleted_at = ?, updated_at = ?, body = '', flagged = NULL, post_id = NULL, video_id = NULL, image = NULL,
           image_ratio = NULL, story_id = NULL, reply_to = NULL, read_at = COALESCE(read_at, ?) WHERE id = ?`,
        now, now, now, m.id,
      );
      await db.run('DELETE FROM message_reactions WHERE message_id = ?', m.id);
      if (m.video_id) await V.removeVideo(ctx, m.video_id);
      if (m.image) deleteUpload(ctx, m.image);
      await pushCounters(ctx, m.recipient_id);
    }
    res.json({ message: await broadcastUpdate(m, req.user) });
  });

  // Répondre à une story (texte ou réaction) : le message part dans la conversation avec l'auteur,
  // avec la miniature de la story ; il compte pour la flamme comme tout message
  r.post('/stories/:id/reply', async (req, res) => {
    const story = await visibleStory(ctx, req.user.id, req.params.id);
    if (!story) fail(404, 'Cette story n’est plus disponible.');
    if (story.user_id === req.user.id) fail(400, 'Tu ne peux pas répondre à ta propre story.');
    const other = await db.get('SELECT * FROM users WHERE id = ? AND banned_at IS NULL AND is_bot = 0', story.user_id);
    if (!other) fail(404, 'Ce compte est introuvable.');
    const body = text(req.body?.body, { field: 'Message', max: 2000 });
    if (!body) fail(400, 'Écris un message.');
    const message = await send(req, other, { body, storyId: story.id });
    const streak = (await streaksFor(ctx, req.user.id, [other.id])).get(other.id) || null;
    const celebration = streak ? await celebrate(ctx, req.user.id, other.id, streak) : null;
    res.status(201).json({ message, streak, celebration, to: authorOf({ ...other, user_id: other.id }) });
  });

  // Partager une vidéo en message à plusieurs personnes, et dans des groupes
  r.post('/share/dm', async (req, res) => {
    const p = await getPost(ctx, intParam(req.body?.postId), req.user, { admin: false });
    if (!p) fail(404, 'Cette vidéo n’est pas disponible.');
    const names = Array.isArray(req.body?.usernames) ? [...new Set(req.body.usernames.map(String))].slice(0, 20) : [];
    const groupIds = Array.isArray(req.body?.groupIds) ? [...new Set(req.body.groupIds.map(intParam).filter(Boolean))].slice(0, 10) : [];
    if (!names.length && !groupIds.length) fail(400, 'Choisis au moins une personne.');
    const body = text(req.body?.body, { field: 'Message', max: 500 });
    const sent = [];
    const groups = [];
    const errors = [];
    for (const name of names) {
      try {
        const other = await findUser(name);
        await send(req, other, { body, postId: p.id });
        sent.push(name);
      } catch (err) {
        errors.push({ username: name, error: err.message });
      }
    }
    for (const id of groupIds) {
      try {
        const place = await G.place(ctx, id, req.user);
        if (!place?.member) fail(404, 'Tu ne fais plus partie de ce groupe.');
        await G.send(ctx, req.user, place, { body, postId: p.id });
        groups.push(id);
      } catch (err) {
        errors.push({ groupId: id, error: err.message });
      }
    }
    if (sent.length + groups.length) await db.run('UPDATE posts SET share_count = share_count + ? WHERE id = ?', sent.length + groups.length, p.id);
    res.json({ sent, groups, errors });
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
    // Groupes, du plus actif au moins actif (le groupe « Tout le monde » en dernier)
    const groups = (await G.groupList(ctx, req.user))
      .sort((a, b) => a.everyone - b.everyone || (b.lastMessage?.createdAt || b.createdAt) - (a.lastMessage?.createdAt || a.createdAt))
      .slice(0, 12)
      .map((g) => ({ id: g.id, name: g.name, emoji: g.emoji, everyone: g.everyone, memberCount: g.memberCount }));
    res.json({ users: rows.map((row) => authorOf(row)), groups });
  });

  // Compteurs ; avec les repères n, m et g (dernière notification, dernier message privé et dernier
  // message de groupe déjà vus par l'application), ce qui vient d'arriver, pour la bannière et le son
  r.get('/counters', async (req, res) => {
    await touchPresence(ctx, req.user.id);
    const c = await counters(ctx, req.user.id);
    // Ably refuse les envois depuis peu : l'application ferme sa connexion et relit plus souvent
    if (ctx.ably && !ctx.ably.ready()) c.push = false;
    if (req.query.n === undefined && req.query.m === undefined) return res.json(c);
    const since = (v) => (v === undefined || v === '' ? null : Math.max(0, Number.parseInt(v, 10) || 0));
    res.json({ ...c, fresh: await freshSince(ctx, req.user.id, { n: since(req.query.n), m: since(req.query.m), g: since(req.query.g) }) });
  });

  // Jeton de la connexion Ably (évènements de ce compte seulement), valable une heure
  r.get('/realtime/token', async (req, res) => {
    if (!ctx.ably?.ready()) fail(404, 'Temps réel indisponible : relecture régulière.', 'NO_PUSH');
    await touchPresence(ctx, req.user.id);
    res.setHeader('Cache-Control', 'no-store');
    res.json(ctx.ably.grant([ctx.ably.channels.user(req.user.id)]));
  });

  // Flux temps réel (Server-Sent Events)
  r.get('/stream', async (req, res) => {
    ctx.hub.attach(req.user.id, req, res);
    ctx.hub.send(req.user.id, 'counters', await counters(ctx, req.user.id));
  });

  return r;
};

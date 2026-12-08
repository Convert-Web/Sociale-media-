'use strict';
// Groupes de discussion (voir src/groups.js) : créer, lire, écrire, réagir, retirer un message,
// ajouter, retirer, nommer admin, renommer, sourdine, quitter. Groupe « Tout le monde » 🗺️ :
// l'administration d'AURUM retire des messages et exclut (ou réintègre) des comptes.
const express = require('express');
const { requireAuth } = require('../auth');
const { fail, text, intParam } = require('../http');
const { throttle } = require('../antispam');
const { assertClean } = require('../contentFilter');
const { authorOf, counters, pushCounters, getPost, touchPresence, groupTyping } = require('../social');
const { REACTIONS } = require('../chat');
const { attachVideo } = require('./videos');
const { deleteUploads } = require('../uploads');
const G = require('../groups');

module.exports = function groupRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;
  r.use('/groups', requireAuth);

  // Groupe dont ce compte fait partie (sinon 404, ou 403 s'il a été exclu de « Tout le monde »)
  async function access(req) {
    const id = intParam(req.params.id);
    const p = id && (await G.place(ctx, id, req.user));
    if (!p) fail(404, 'Ce groupe n’existe plus.', 'GROUP_GONE');
    if (p.excluded) fail(403, 'L’administration d’AURUM t’a retiré de ce groupe.', 'GROUP_EXCLUDED');
    if (!p.member) fail(404, 'Tu ne fais plus partie de ce groupe.', 'NOT_MEMBER');
    return p;
  }

  const groupRow = (id) => db.get('SELECT * FROM chat_groups WHERE id = ?', id);
  const lastId = async (groupId) => (await db.get('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE group_id = ?', groupId)).id;

  // Créer un groupe : un nom, un émoji, des membres (au moins une personne)
  r.post('/groups', async (req, res) => {
    const name = text(req.body?.name, { field: 'Nom du groupe', max: 40, required: true });
    assertClean('Nom du groupe', name);
    const emoji = req.body?.emoji === undefined ? '💬' : G.cleanEmoji(req.body.emoji);
    if (!emoji) fail(400, 'Choisis un émoji pour l’icône du groupe.');
    const names = G.usernameList(req.body?.usernames);
    if (!names.length) fail(400, 'Ajoute au moins une personne.');
    await throttle(ctx, req.user, 'group');
    const { users, skipped } = await G.candidates(ctx, req.user, names);
    if (!users.length) fail(400, skipped.length === 1 ? skipped[0].reason : 'Personne ne peut être ajouté à ce groupe.', 'GROUP_REFUSED');
    if (users.length + 1 > G.MAX_MEMBERS) fail(400, `Un groupe compte ${G.MAX_MEMBERS} membres au plus.`, 'GROUP_FULL');
    const now = Date.now();
    const id = await db.transaction(async (t) => {
      const { lastInsertRowid } = await t.run(
        'INSERT INTO chat_groups (name, emoji, owner_id, everyone, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
        name, emoji, req.user.id, now, now,
      );
      await t.run("INSERT INTO chat_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)", lastInsertRowid, req.user.id, now);
      for (const u of users) await t.run("INSERT INTO chat_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", lastInsertRowid, u.id, now);
      await G.addEvent(t, lastInsertRowid, { t: 'created', by: req.user.id, name }, now);
      const ev = await G.addEvent(t, lastInsertRowid, { t: 'added', by: req.user.id, users: users.map((u) => u.id) }, now);
      await t.run('UPDATE chat_members SET read_id = ? WHERE group_id = ? AND user_id = ?', ev, lastInsertRowid, req.user.id);
      return lastInsertRowid;
    });
    const group = await groupRow(id);
    await G.announceAdded(ctx, group, req.user, users);
    const member = await db.get('SELECT * FROM chat_members WHERE group_id = ? AND user_id = ?', id, req.user.id);
    res.status(201).json({ group: await G.info(ctx, group, member, req.user, { members: true }), skipped });
  });

  // La conversation. Paramètres comme pour les messages privés : before (plus anciens), after
  // (arrivés depuis), since (modifiés depuis : réactions, retraits), peek (lecture d'avance, rien
  // n'est marqué comme lu), v (version des infos du groupe déjà connue : membres renvoyés si elle a changé)
  r.get('/groups/:id', async (req, res) => {
    const { group: g, member } = await access(req);
    const me = req.user.id;
    const peek = req.query.peek === '1';
    if (!peek) await touchPresence(ctx, me);
    const before = intParam(req.query.before);
    const after = intParam(req.query.after);
    const since = intParam(req.query.since);
    const limit = 50;
    const rows = after
      ? await db.all(
          `SELECT * FROM chat_messages c WHERE c.group_id = ? AND c.id > ? AND c.id > ? AND ${G.SHOWN('c')} ORDER BY c.id ASC LIMIT 200`,
          g.id, member.since_id, after, me, me,
        )
      : (
          await db.all(
            `SELECT * FROM chat_messages c WHERE c.group_id = ? AND c.id > ? AND (? IS NULL OR c.id < ?) AND ${G.SHOWN('c')} ORDER BY c.id DESC LIMIT ?`,
            g.id, member.since_id, before, before, me, me, limit,
          )
        ).reverse();
    // Ouverture : premier message non lu (séparateur « Non lus »), puis tout est marqué comme lu
    const unreadFrom = !before && !after ? member.read_id : undefined;
    if (!peek && !before) {
      const top = await lastId(g.id);
      if (top > member.read_id) {
        await db.run('UPDATE chat_members SET read_id = ? WHERE group_id = ? AND user_id = ? AND read_id < ?', top, g.id, me, top);
        await pushCounters(ctx, me);
        if (!g.everyone) await G.broadcast(ctx, g, 'gread', { by: me }, { hiddenFrom: me });
      }
    }
    const changedRows = since
      ? await db.all(
          `SELECT * FROM chat_messages c WHERE c.group_id = ? AND c.updated_at > ? AND c.id > ? AND ${G.SHOWN('c')} ORDER BY c.updated_at ASC LIMIT 200`,
          g.id, since, member.since_id, me, me,
        )
      : [];
    // « Vu par tous » : jusqu'où tous les autres membres ont lu (pas pour « Tout le monde »)
    const seen = g.everyone
      ? null
      : await db.get(
          `SELECT MIN(gm.read_id) AS id, COUNT(*) AS n FROM chat_members gm JOIN users u ON u.id = gm.user_id
           WHERE gm.group_id = ? AND gm.user_id != ? AND gm.role != 'out' AND u.banned_at IS NULL
             AND gm.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)`,
          g.id, me, me, me,
        );
    const version = g.updated_at || g.created_at;
    const full = (!after && !before) || (req.query.v !== undefined && Number(req.query.v) !== version);
    res.json({
      group: full ? await G.info(ctx, g, member, req.user, { members: true }) : { id: g.id, updatedAt: version },
      messages: await G.hydrate(ctx, rows, req.user),
      changed: since ? await G.hydrate(ctx, changedRows, req.user) : undefined,
      now: Date.now(),
      hasMore: !after && rows.length === limit,
      seenUpTo: seen?.n ? seen.id : null,
      typing: await groupTyping(ctx, g.id, me),
      unreadFrom,
    });
  });

  // Écrire dans le groupe : texte, publication partagée, vidéo, photo, réponse à un message
  r.post('/groups/:id', async (req, res) => {
    const p = await access(req);
    const { group: g, member } = p;
    const me = req.user.id;
    const body = text(req.body?.body, { field: 'Message', max: 2000 });
    let postId = null;
    if (req.body?.postId) {
      const post = await getPost(ctx, intParam(req.body.postId), req.user, { admin: false });
      if (!post) fail(404, 'Cette vidéo n’est pas disponible.');
      postId = post.id;
    }
    if (g.everyone && (req.body?.videoId || req.body?.image)) {
      fail(400, 'Dans « Tout le monde », on écrit et on partage des publications. Les photos et les vidéos, c’est dans tes groupes et tes messages.', 'NO_MEDIA');
    }
    // Vidéo filmée ou choisie sur le téléphone, envoyée d'abord en morceaux (/api/videos)
    let videoId = null;
    if (req.body?.videoId) {
      if (postId) fail(400, 'Une vidéo à la fois.');
      const video = typeof req.body.videoId === 'string' ? await attachVideo(ctx, req.user, req.body.videoId) : null;
      if (!video) fail(400, 'La vidéo n’a pas été entièrement envoyée. Réessaie.');
      videoId = video.id;
    }
    // Photo envoyée d'abord (/api/media)
    let image = null;
    let imageRatio = null;
    if (req.body?.image) {
      if (postId || videoId) fail(400, 'Une photo ou une vidéo à la fois.');
      const m = typeof req.body.image === 'string' && /^\/media\/([a-f0-9]{32})\.(jpg|png|gif|webp)$/.exec(req.body.image);
      const row = m && (await db.get('SELECT id, owner_id FROM media WHERE id = ?', m[1]));
      if (!row || row.owner_id !== me) fail(400, 'La photo n’a pas été entièrement envoyée. Réessaie.');
      image = req.body.image;
      const ratio = Number(req.body.ratio);
      imageRatio = Number.isFinite(ratio) && ratio > 0.2 && ratio < 5 ? Math.round(ratio * 1000) / 1000 : null;
    }
    // Réponse à un message de ce groupe
    let replyTo = null;
    if (req.body?.replyTo) {
      const q = await db.get(
        `SELECT c.id FROM chat_messages c WHERE c.id = ? AND c.group_id = ? AND c.id > ? AND c.deleted_at IS NULL AND c.sender_id IS NOT NULL AND ${G.SHOWN('c')}`,
        intParam(req.body.replyTo), g.id, member.since_id, me, me,
      );
      if (!q) fail(400, 'Ce message n’existe plus.');
      replyTo = q.id;
    }
    if (!body && !postId && !videoId && !image) fail(400, 'Écris un message.');
    const message = await G.send(ctx, req.user, p, { body, postId, videoId, image, imageRatio, replyTo });
    res.status(201).json({ message });
  });

  r.post('/groups/:id/read', async (req, res) => {
    const { group: g, member } = await access(req);
    const top = await lastId(g.id);
    if (top > member.read_id) {
      await db.run('UPDATE chat_members SET read_id = ? WHERE group_id = ? AND user_id = ? AND read_id < ?', top, g.id, req.user.id, top);
      if (!g.everyone) await G.broadcast(ctx, g, 'gread', { by: req.user.id }, { hiddenFrom: req.user.id });
    }
    res.json({ counters: await counters(ctx, req.user.id) });
  });

  // « Écrit… » : signal aux membres connectés (temps réel), ou noté pour la relecture régulière
  r.post('/groups/:id/typing', async (req, res) => {
    const { group: g } = await access(req);
    await touchPresence(ctx, req.user.id, null, g.id);
    // « Tout le monde » avec Ably : pas d'envoi à chaque compte connecté (quota gratuit), le signal
    // est lu à la relecture de la conversation
    if (!(g.everyone && ctx.hub.remote)) {
      await G.broadcast(ctx, g, 'gtyping', { from: { id: req.user.id, name: G.firstName(req.user.display_name) } }, { hiddenFrom: req.user.id });
    }
    res.json({ ok: true });
  });

  // Sourdine : plus de notifications, et le groupe ne compte plus dans les messages non lus
  r.post('/groups/:id/mute', async (req, res) => {
    const { group: g } = await access(req);
    const muted = req.body?.muted !== false;
    await db.run('UPDATE chat_members SET muted = ? WHERE group_id = ? AND user_id = ?', muted ? 1 : 0, g.id, req.user.id);
    await pushCounters(ctx, req.user.id);
    res.json({ muted, counters: await counters(ctx, req.user.id) });
  });

  r.post('/groups/:id/leave', async (req, res) => {
    const { group: g } = await access(req);
    if (g.everyone) fail(400, 'Tout le monde est dans ce groupe : on ne peut pas le quitter. Tu peux le mettre en sourdine.', 'EVERYONE');
    const out = await db.transaction((t) => G.removeMember(t, g, req.user.id, { event: { t: 'left', by: req.user.id } }));
    await deleteUploads(ctx, out.media);
    if (!out.deleted) await G.broadcast(ctx, g, 'gchange', {});
    await pushCounters(ctx, req.user.id);
    res.json({ ok: true, counters: await counters(ctx, req.user.id) });
  });

  // Nom et icône (admins)
  r.patch('/groups/:id', async (req, res) => {
    const { group: g, member } = await access(req);
    if (g.everyone) fail(403, 'Le groupe « Tout le monde » garde son nom et son icône.');
    if (!G.isAdmin(g, member, req.user)) fail(403, 'Seuls les admins du groupe peuvent le modifier.');
    const events = [];
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, { field: 'Nom du groupe', max: 40, required: true });
      assertClean('Nom du groupe', name);
      if (name !== g.name) {
        await db.run('UPDATE chat_groups SET name = ? WHERE id = ?', name, g.id);
        events.push({ t: 'renamed', by: req.user.id, name });
      }
    }
    if (req.body?.emoji !== undefined) {
      const emoji = G.cleanEmoji(req.body.emoji);
      if (!emoji) fail(400, 'Choisis un émoji pour l’icône du groupe.');
      if (emoji !== g.emoji) {
        await db.run('UPDATE chat_groups SET emoji = ? WHERE id = ?', emoji, g.id);
        events.push({ t: 'emoji', by: req.user.id, emoji });
      }
    }
    if (events.length) {
      const now = Date.now();
      for (const ev of events) await G.addEvent(db, g.id, ev, now);
      await db.run('UPDATE chat_groups SET updated_at = ? WHERE id = ?', now, g.id);
      await G.broadcast(ctx, g, 'gchange', {});
    }
    res.json({ group: await G.info(ctx, await groupRow(g.id), member, req.user, { members: true }) });
  });

  // Ajouter des membres (admins). « Tout le monde » : l'administration réintègre des comptes exclus
  r.post('/groups/:id/members', async (req, res) => {
    const { group: g, member } = await access(req);
    const names = G.usernameList(req.body?.usernames);
    if (!names.length) fail(400, 'Choisis au moins une personne.');
    if (g.everyone) {
      if (!req.user.is_admin) fail(403, 'Tout le monde est déjà dans ce groupe.');
      const back = [];
      for (const name of names) {
        const u = await db.get('SELECT id, username FROM users WHERE username = ?', name);
        if (!u) continue;
        const { changes } = await db.run("UPDATE chat_members SET role = 'member' WHERE group_id = ? AND user_id = ? AND role = 'out'", g.id, u.id);
        if (!changes) continue;
        back.push(u.username);
        if (ctx.hub.isOnline(u.id)) ctx.hub.send(u.id, 'gchange', { groupId: g.id, added: true });
      }
      return res.json({ added: back, skipped: [] });
    }
    if (!G.isAdmin(g, member, req.user)) fail(403, 'Seuls les admins du groupe peuvent ajouter des membres.');
    const current = await db.all("SELECT user_id FROM chat_members WHERE group_id = ? AND role != 'out'", g.id);
    const { users, skipped } = await G.candidates(ctx, req.user, names, new Set(current.map((x) => x.user_id)));
    if (current.length + users.length > G.MAX_MEMBERS) fail(400, `Un groupe compte ${G.MAX_MEMBERS} membres au plus.`, 'GROUP_FULL');
    if (users.length) {
      const now = Date.now();
      // Les nouveaux venus voient les messages arrivés après eux
      const top = await lastId(g.id);
      for (const u of users) {
        await db.run(
          "INSERT INTO chat_members (group_id, user_id, role, joined_at, since_id, read_id) VALUES (?, ?, 'member', ?, ?, ?) ON CONFLICT(group_id, user_id) DO NOTHING",
          g.id, u.id, now, top, top,
        );
      }
      await G.addEvent(db, g.id, { t: 'added', by: req.user.id, users: users.map((u) => u.id) }, now);
      await db.run('UPDATE chat_groups SET updated_at = ? WHERE id = ?', now, g.id);
      await G.broadcast(ctx, g, 'gchange', {});
      await G.announceAdded(ctx, g, req.user, users);
    }
    res.json({
      added: users.map((u) => authorOf({ ...u, user_id: u.id })),
      skipped,
      group: await G.info(ctx, await groupRow(g.id), member, req.user, { members: true }),
    });
  });

  // Retirer un membre (admins). « Tout le monde » : l'administration exclut un compte
  r.delete('/groups/:id/members/:userId', async (req, res) => {
    const { group: g, member } = await access(req);
    const target = intParam(req.params.userId);
    if (!target) fail(404, 'Ce compte ne fait pas partie du groupe.');
    if (target === req.user.id) fail(400, 'Pour partir, choisis « Quitter le groupe ».');
    if (g.everyone) {
      if (!req.user.is_admin) fail(403, 'Seule l’administration d’AURUM peut retirer quelqu’un de ce groupe.');
      const u = await db.get('SELECT id, is_admin FROM users WHERE id = ?', target);
      if (!u) fail(404, 'Ce compte est introuvable.');
      if (u.is_admin) fail(400, 'Ce compte fait partie de l’administration.');
      await db.run(
        "INSERT INTO chat_members (group_id, user_id, role, joined_at, muted) VALUES (?, ?, 'out', ?, 1) ON CONFLICT(group_id, user_id) DO UPDATE SET role = 'out'",
        g.id, target, Date.now(),
      );
      if (ctx.hub.isOnline(target)) ctx.hub.send(target, 'gchange', { groupId: g.id, removed: true });
      await pushCounters(ctx, target);
      return res.json({ ok: true });
    }
    if (!G.isAdmin(g, member, req.user)) fail(403, 'Seuls les admins du groupe peuvent retirer quelqu’un.');
    const row = await db.get("SELECT 1 FROM chat_members WHERE group_id = ? AND user_id = ? AND role != 'out'", g.id, target);
    if (!row) fail(404, 'Ce compte ne fait pas partie du groupe.');
    await db.transaction((t) => G.removeMember(t, g, target, { event: { t: 'removed', by: req.user.id, users: [target] } }));
    if (ctx.hub.isOnline(target)) ctx.hub.send(target, 'gchange', { groupId: g.id, removed: true });
    await pushCounters(ctx, target);
    await G.broadcast(ctx, g, 'gchange', {});
    res.json({ ok: true, group: await G.info(ctx, await groupRow(g.id), member, req.user, { members: true }) });
  });

  // Nommer admin, ou retirer ce rôle (admins)
  r.post('/groups/:id/admins/:userId', async (req, res) => {
    const { group: g, member } = await access(req);
    if (g.everyone) fail(400, 'Le groupe « Tout le monde » est géré par l’administration d’AURUM.');
    if (!G.isAdmin(g, member, req.user)) fail(403, 'Seuls les admins du groupe peuvent nommer des admins.');
    const target = intParam(req.params.userId);
    if (target === req.user.id) fail(400, 'Choisis un autre membre du groupe.');
    const row = target && (await db.get("SELECT role FROM chat_members WHERE group_id = ? AND user_id = ? AND role != 'out'", g.id, target));
    if (!row) fail(404, 'Ce compte ne fait pas partie du groupe.');
    const role = req.body?.admin === false ? 'member' : 'admin';
    if (row.role !== role) {
      const now = Date.now();
      await db.run('UPDATE chat_members SET role = ? WHERE group_id = ? AND user_id = ?', role, g.id, target);
      await G.addEvent(db, g.id, { t: role === 'admin' ? 'admin' : 'unadmin', by: req.user.id, users: [target] }, now);
      await db.run('UPDATE chat_groups SET updated_at = ? WHERE id = ?', now, g.id);
      await G.broadcast(ctx, g, 'gchange', {});
    }
    res.json({ group: await G.info(ctx, await groupRow(g.id), member, req.user, { members: true }) });
  });

  // Message du groupe visible par ce compte (évènements exclus)
  async function groupMessage(req, { group, member }) {
    const id = intParam(req.params.mid);
    const m = id && (await db.get(
      `SELECT c.* FROM chat_messages c WHERE c.id = ? AND c.group_id = ? AND c.id > ? AND c.sender_id IS NOT NULL AND ${G.SHOWN('c')}`,
      id, group.id, member.since_id, req.user.id, req.user.id,
    ));
    if (!m) fail(404, 'Ce message n’existe plus.');
    return m;
  }

  // Message modifié (réaction, retrait) : renvoyé à jour, et aux membres connectés
  async function changed(group, id, viewer) {
    const row = await db.get('SELECT * FROM chat_messages WHERE id = ?', id);
    const [shared] = await G.hydrate(ctx, [row], viewer, { neutral: true });
    for (const m of await G.onlineMembers(ctx, group, row.sender_id)) ctx.hub.send(m.id, 'gmsgupdate', { groupId: group.id, message: shared });
    return (await G.hydrate(ctx, [row], viewer))[0];
  }

  // Réagir (une réaction par personne ; la même une seconde fois se retire avec DELETE)
  r.post('/groups/:id/messages/:mid/react', async (req, res) => {
    const p = await access(req);
    const m = await groupMessage(req, p);
    if (m.deleted_at) fail(400, 'Ce message a été retiré.');
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji : '';
    if (!REACTIONS.includes(emoji)) fail(400, 'Réaction inconnue.');
    const now = Date.now();
    await db.run(
      `INSERT INTO chat_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
      m.id, req.user.id, emoji, now,
    );
    await db.run('UPDATE chat_messages SET updated_at = ? WHERE id = ?', now, m.id);
    res.json({ message: await changed(p.group, m.id, req.user) });
  });

  r.delete('/groups/:id/messages/:mid/react', async (req, res) => {
    const p = await access(req);
    const m = await groupMessage(req, p);
    const { changes } = await db.run('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ?', m.id, req.user.id);
    if (changes) await db.run('UPDATE chat_messages SET updated_at = ? WHERE id = ?', Date.now(), m.id);
    res.json({ message: changes ? await changed(p.group, m.id, req.user) : (await G.hydrate(ctx, [m], req.user))[0] });
  });

  // Retirer un message : le sien, ou n'importe lequel pour un admin du groupe (« Tout le monde » :
  // l'administration d'AURUM). Il reste « Message retiré ».
  r.delete('/groups/:id/messages/:mid', async (req, res) => {
    const p = await access(req);
    const m = await groupMessage(req, p);
    if (m.sender_id !== req.user.id && !G.isAdmin(p.group, p.member, req.user)) fail(403, 'Tu ne peux retirer que tes propres messages.');
    if (!m.deleted_at) await G.wipeMessage(ctx, m, req.user.id);
    res.json({ message: await changed(p.group, m.id, req.user) });
  });

  return r;
};

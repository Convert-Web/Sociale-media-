'use strict';
const express = require('express');
const { requireAuth, requireAdmin } = require('../auth');
const { fail, text, intParam } = require('../http');
const { deletePost, deleteUser, deleteComment } = require('../accounts');
const { deleteUploads } = require('../uploads');
const V = require('../videos');
const G = require('../groups');
const { tellAdmins } = require('../contentFilter');

const REASONS = {
  spam: 'Spam ou arnaque',
  inappropriate: 'Nudité ou contenu sexuel',
  violence: 'Violence ou contenu choquant',
  harassment: 'Harcèlement ou propos haineux',
  dangerous: 'Actes dangereux',
  minor: 'Sécurité des mineurs',
  fake: 'Faux compte ou usurpation',
  ip: 'Atteinte à la propriété intellectuelle',
  other: 'Autre',
  // Signalements automatiques (reporter_id = 0) : filtre des mots, contrôle des images
  auto: 'Filtre automatique',
  nsfw: 'Image repérée par le contrôle automatique',
};
// Motifs réservés aux signalements automatiques
const AUTOMATIC = new Set(['auto', 'nsfw']);
const TYPES = ['post', 'user', 'comment', 'message', 'groupmsg', 'live'];

module.exports = function moderationRoutes(ctx) {
  const r = express.Router();
  const { db } = ctx;

  const targetExists = async (type, id, user) => {
    if (type === 'post') return db.get('SELECT id FROM posts WHERE id = ?', id);
    if (type === 'comment') return db.get('SELECT id FROM comments WHERE id = ?', id);
    // Message privé : seul son destinataire peut le signaler
    if (type === 'message') return db.get('SELECT id FROM messages WHERE id = ? AND recipient_id = ?', id, user.id);
    // Message de groupe : un membre qui le voit (pas le sien)
    if (type === 'groupmsg') {
      return db.get(
        `SELECT c.id FROM chat_messages c JOIN chat_members gm ON gm.group_id = c.group_id AND gm.user_id = ? AND gm.role != 'out'
         WHERE c.id = ? AND c.sender_id IS NOT NULL AND c.sender_id != ? AND c.id > gm.since_id AND c.deleted_at IS NULL`,
        user.id, id, user.id,
      );
    }
    if (type === 'live') return db.get('SELECT id FROM lives WHERE id = ?', id);
    return db.get('SELECT id FROM users WHERE id = ? AND is_bot = 0', id);
  };

  r.post('/reports', requireAuth, async (req, res) => {
    const type = req.body?.type;
    const id = intParam(req.body?.id);
    if (!TYPES.includes(type) || !id) fail(400, 'Signalement invalide.');
    if (!REASONS[req.body?.reason] || AUTOMATIC.has(req.body.reason)) fail(400, 'Choisis un motif.');
    if (!(await targetExists(type, id, req.user))) fail(404, 'Contenu introuvable.');
    if (type === 'user' && id === req.user.id) fail(400, 'Tu ne peux pas te signaler toi-même.');
    const details = text(req.body?.details, { field: 'Précisions', max: 500 });
    const reason = details ? `${req.body.reason}: ${details}` : req.body.reason;
    const already = await db.get(
      'SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND resolved_at IS NULL',
      req.user.id, type, id,
    );
    if (!already) {
      await db.run(
        'INSERT INTO reports (reporter_id, target_type, target_id, reason, created_at) VALUES (?, ?, ?, ?, ?)',
        req.user.id, type, id, reason, Date.now(),
      );
      await holdIfReported(type, id);
    }
    res.status(201).json({ ok: true });
  });

  // Assez de personnes différentes ont signalé ce contenu : il est masqué en attendant la décision
  // de l'administration (publication visible de son auteur seul ; commentaire replié derrière un
  // avertissement). Celles dont un signalement sur ce contenu a déjà été classé ne comptent plus :
  // un contenu examiné ne peut pas être masqué de nouveau par les mêmes personnes.
  async function holdIfReported(type, id) {
    const needed = ctx.config.reportsToHide;
    if (!needed || (type !== 'post' && type !== 'comment')) return;
    const { n } = await db.get(
      `SELECT COUNT(DISTINCT r.reporter_id) AS n FROM reports r
       WHERE r.target_type = ? AND r.target_id = ? AND r.resolved_at IS NULL AND r.reporter_id != 0
         AND NOT EXISTS (SELECT 1 FROM reports d WHERE d.target_type = r.target_type AND d.target_id = r.target_id
                         AND d.reporter_id = r.reporter_id AND d.resolved_at IS NOT NULL)`,
      type, id,
    );
    if (n < needed) return;
    const { changes } = type === 'post'
      ? await db.run('UPDATE posts SET held = 1 WHERE id = ? AND held = 0', id)
      : await db.run(
          "UPDATE comments SET flagged = CASE WHEN flagged IS NULL OR flagged = '' THEN 'signale' ELSE flagged || ',signale' END WHERE id = ? AND (flagged IS NULL OR ',' || flagged || ',' NOT LIKE '%,signale,%')",
          id,
        );
    if (changes) await tellAdmins(ctx, type === 'post' ? 'Publication masquée' : 'Commentaire masqué', `Signalé par ${n} personnes — à examiner dans l’administration.`);
  }

  // Signalements classés : la publication réapparaît, le commentaire perd son avertissement
  async function release(type, id) {
    if (type === 'post') await db.run('UPDATE posts SET held = 0 WHERE id = ? AND held = 1', id);
    if (type === 'comment') {
      const c = await db.get('SELECT flagged FROM comments WHERE id = ?', id);
      const rest = String(c?.flagged || '').split(',').filter((x) => x && x !== 'signale');
      if (c?.flagged && rest.length !== c.flagged.split(',').length) await db.run('UPDATE comments SET flagged = ? WHERE id = ?', rest.join(',') || null, id);
    }
  }

  // File des signalements ouverts, avec un aperçu du contenu visé
  r.get('/admin/reports', requireAdmin, async (_req, res) => {
    const rows = await db.all(
      `SELECT r.id, r.target_type, r.target_id, r.reason, r.created_at,
              rep.username AS reporter,
              (SELECT COUNT(*) FROM reports r2 WHERE r2.target_type = r.target_type AND r2.target_id = r.target_id AND r2.resolved_at IS NULL) AS total
       FROM reports r LEFT JOIN users rep ON rep.id = r.reporter_id
       WHERE r.resolved_at IS NULL ORDER BY r.id DESC LIMIT 300`,
    );
    // Un même contenu signalé par plusieurs personnes : une seule carte (motifs et auteurs réunis)
    const byTarget = new Map();
    for (const row of rows) {
      const key = `${row.target_type}:${row.target_id}`;
      const g = byTarget.get(key);
      if (g) {
        if (row.reporter && !g.reporters.includes(row.reporter)) g.reporters.push(row.reporter);
        g.reasons.add(row.reason.split(': ')[0]);
      } else {
        byTarget.set(key, { ...row, reporters: row.reporter ? [row.reporter] : [], reasons: new Set([row.reason.split(': ')[0]]) });
      }
    }
    const reports = [];
    for (const row of [...byTarget.values()].slice(0, 100)) {
      let target = null;
      if (row.target_type === 'post') {
        const p = await db.get('SELECT p.id, p.body, p.image, p.held, u.username, u.display_name FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ?', row.target_id);
        if (p) target = { id: p.id, text: p.body, image: p.image, author: p.username, authorName: p.display_name, link: `/@${p.username}/video/${p.id}`, held: Boolean(p.held) };
      } else if (row.target_type === 'comment') {
        const c = await db.get(
          'SELECT c.id, c.body, c.post_id, c.flagged, u.username, u.display_name, pu.username AS owner FROM comments c JOIN users u ON u.id = c.user_id JOIN posts p ON p.id = c.post_id JOIN users pu ON pu.id = p.user_id WHERE c.id = ?',
          row.target_id,
        );
        if (c) target = { id: c.id, text: c.body, author: c.username, authorName: c.display_name, link: `/@${c.owner}/video/${c.post_id}?commentaire=${c.id}`, held: String(c.flagged || '').split(',').includes('signale') };
      } else if (row.target_type === 'message') {
        // Seul le message signalé est montré à l'administration, jamais le reste de la conversation
        const m = await db.get(
          `SELECT m.id, m.body, m.video_id, m.image AS photo, v.mime, v.poster, s.username, s.display_name, r.username AS to_username, r.display_name AS to_name
           FROM messages m JOIN users s ON s.id = m.sender_id JOIN users r ON r.id = m.recipient_id
           LEFT JOIN videos v ON v.id = m.video_id WHERE m.id = ?`,
          row.target_id,
        );
        // Vidéo signalée : visible de l'administration (adresse réservée, ouverte aux admins tant que le signalement existe)
        const video = m?.video_id ? V.dmVideoUrl(m.video_id, V.TYPES[m.mime] || 'mp4') : null;
        // Photo signalée : même adresse réservée que pour les deux personnes de la conversation
        const photo = m?.photo ? `/media/dm/m/${m.id}.${String(m.photo).split('.').pop()}` : null;
        if (m) target = { id: m.id, text: m.body || (video ? 'Vidéo envoyée en message' : photo ? 'Photo envoyée en message' : ''), image: photo || (m?.video_id && m.poster ? V.dmPosterUrl(m.video_id) : null), author: m.username, authorName: m.display_name, link: video || photo, to: m.to_username, toName: m.to_name };
      } else if (row.target_type === 'groupmsg') {
        // Message de groupe : seul le message signalé est montré, avec le nom du groupe
        const m = await db.get(
          `SELECT c.id, c.body, c.video_id, c.image AS photo, c.deleted_at, v.mime, v.poster, s.username, s.display_name, g.name AS group_name, g.emoji AS group_emoji
           FROM chat_messages c JOIN users s ON s.id = c.sender_id JOIN chat_groups g ON g.id = c.group_id
           LEFT JOIN videos v ON v.id = c.video_id WHERE c.id = ?`,
          row.target_id,
        );
        const video = m?.video_id ? V.dmVideoUrl(m.video_id, V.TYPES[m.mime] || 'mp4') : null;
        const photo = m?.photo ? G.groupImageUrl(m.id, m.photo) : null;
        if (m && !m.deleted_at) target = { id: m.id, text: m.body || (video ? 'Vidéo envoyée dans le groupe' : photo ? 'Photo envoyée dans le groupe' : ''), image: photo || (m.video_id && m.poster ? V.dmPosterUrl(m.video_id) : null), author: m.username, authorName: m.display_name, link: video || photo, group: `${m.group_emoji} ${m.group_name}` };
      } else if (row.target_type === 'live') {
        const l = await db.get('SELECT l.id, l.title, l.ended_at, u.username, u.display_name FROM lives l JOIN users u ON u.id = l.user_id WHERE l.id = ?', row.target_id);
        if (l) target = { id: l.id, text: l.title || 'LIVE', author: l.username, authorName: l.display_name, link: l.ended_at ? `/@${l.username}` : `/live/${l.username}` };
      } else {
        const u = await db.get('SELECT id, username, display_name, bio FROM users WHERE id = ?', row.target_id);
        if (u) target = { id: u.id, text: u.bio, author: u.username, authorName: u.display_name, link: `/@${u.username}` };
      }
      const [code, ...rest] = row.reason.split(': ');
      reports.push({
        id: row.id,
        type: row.target_type,
        reason: REASONS[code] || code,
        details: rest.join(': ') || null,
        reporter: row.reporter,
        reporters: row.reporters,
        reasons: [...row.reasons].map((c) => REASONS[c] || c),
        automatic: AUTOMATIC.has(code),
        total: row.total,
        createdAt: row.created_at,
        target,
      });
    }
    res.json({ reports });
  });

  // Traiter un signalement : « dismiss » (classer) ou « remove » (supprimer le contenu, arrêter le LIVE ou suspendre le compte)
  r.post('/admin/reports/:id/resolve', requireAdmin, async (req, res) => {
    const id = intParam(req.params.id);
    const report = id && (await db.get('SELECT * FROM reports WHERE id = ?', id));
    if (!report) fail(404, 'Signalement introuvable.');
    const action = req.body?.action === 'remove' ? 'remove' : 'dismiss';
    if (action === 'remove') {
      if (report.target_type === 'post') {
        if (await db.get('SELECT 1 FROM posts WHERE id = ?', report.target_id)) await deleteUploads(ctx, await deletePost(ctx, report.target_id));
      } else if (report.target_type === 'comment') {
        await deleteComment(ctx, report.target_id);
      } else if (report.target_type === 'message') {
        const msg = await db.get('SELECT video_id, image FROM messages WHERE id = ?', report.target_id);
        await db.run('DELETE FROM message_reactions WHERE message_id = ?', report.target_id);
        await db.run('DELETE FROM messages WHERE id = ?', report.target_id);
        if (msg?.video_id) await V.removeVideo(ctx, msg.video_id);
        if (msg?.image) await deleteUploads(ctx, [msg.image]);
      } else if (report.target_type === 'groupmsg') {
        // Message de groupe : retiré (il reste « Message retiré par un admin » dans le groupe)
        const msg = await db.get('SELECT * FROM chat_messages WHERE id = ?', report.target_id);
        if (msg && !msg.deleted_at) await G.wipeMessage(ctx, msg, req.user.id);
      } else if (report.target_type === 'live') {
        await db.run('UPDATE lives SET ended_at = COALESCE(ended_at, ?) WHERE id = ?', Date.now(), report.target_id);
      } else {
        // Compte : suspendu (il ne peut plus se connecter, ses contenus disparaissent du site)
        if (report.target_id === req.user.id) fail(400, 'Tu ne peux pas suspendre ton propre compte.');
        await db.run('UPDATE users SET banned_at = ? WHERE id = ?', Date.now(), report.target_id);
        await db.run('DELETE FROM sessions WHERE user_id = ?', report.target_id);
      }
    } else {
      await release(report.target_type, report.target_id);
    }
    await db.run(
      'UPDATE reports SET resolved_at = ? WHERE target_type = ? AND target_id = ? AND resolved_at IS NULL',
      Date.now(), report.target_type, report.target_id,
    );
    res.json({ ok: true });
  });

  return r;
};

module.exports.REASONS = REASONS;

'use strict';
// Envoi d'une vidéo en plusieurs morceaux : ouverture, morceaux de 1 Mo, finalisation.
// Avec Cloudflare R2 (src/r2.js) : le téléphone envoie lui-même les parties (8 Mo) à R2 par des
// adresses signées ici ; le serveur ouvre l'envoi, puis vérifie et assemble la vidéo à la fin.
const express = require('express');
const { requireAuth } = require('../auth');
const { fail } = require('../http');
const { single, saveImage, deleteUploads } = require('../uploads');
const V = require('../videos');

module.exports = function videoRoutes(ctx) {
  const r = express.Router();
  const { db, config } = ctx;
  r.use('/videos', requireAuth);

  // Espace vidéo plein : l'administration est prévenue, l'envoi est refusé
  async function storageFull() {
    const { sendPush } = require('../push');
    for (const a of await db.all('SELECT id FROM users WHERE is_admin = 1')) {
      sendPush(ctx, a.id, { title: 'Espace vidéo plein', body: 'Supprime d’anciennes vidéos ou augmente VIDEO_STORAGE_MB.', url: '/admin', tag: 'video-storage' }).catch(() => {});
    }
    fail(409, 'L’espace vidéo est plein pour le moment. L’administration a été prévenue.', 'VIDEO_STORAGE_FULL');
  }

  // Place qu'un seul compte peut occuper avec des vidéos pas encore utilisées
  const pendingLimit = () => V.PENDING_VIDEOS * V.maxBytes(ctx);
  const tooManyPending = () => fail(429, 'Tu as déjà plusieurs envois en attente. Termine-les ou annule-les, puis réessaie.', 'UPLOADS_PENDING');
  async function pendingBytes(userId, exceptId = '') {
    const row = await db.get(`SELECT COALESCE(SUM(y.size), 0) AS bytes FROM videos y WHERE y.owner_id = ? AND y.id != ? AND ${V.unused('y')}`, userId, exceptId);
    return row.bytes;
  }

  // Compte à sa limite : ses envois abandonnés sont effacés (vidéo terminée mais pas utilisée depuis
  // une heure, envoi interrompu depuis deux heures)
  async function releaseAbandoned(user, size) {
    const { open } = await db.get('SELECT COUNT(*) AS open FROM videos WHERE owner_id = ? AND complete = 0', user.id);
    if (open < V.MAX_OPEN && (await pendingBytes(user.id)) + size <= pendingLimit()) return;
    const now = Date.now();
    const old = await db.all(
      `SELECT y.id FROM videos y WHERE y.owner_id = ? AND y.created_at < (CASE y.complete WHEN 1 THEN ? ELSE ? END) AND ${V.unused('y')}`,
      user.id, now - 3600 * 1000, now - 2 * 3600 * 1000,
    );
    for (const v of old) await V.removeVideo(ctx, v.id);
  }

  // Limites par compte, puis espace total (celui de la base ; la place dans R2 est vue à part)
  async function refuseIfNoRoom(user, size, storage = 'db') {
    if (!user.is_admin) {
      const { n, open } = await db.get(
        'SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN complete = 0 THEN 1 ELSE 0 END), 0) AS open FROM videos WHERE owner_id = ? AND (created_at > ? OR complete = 0)',
        user.id, Date.now() - 24 * 3600 * 1000,
      );
      if (n >= V.PER_DAY) fail(429, 'Tu as envoyé beaucoup de vidéos aujourd’hui. Réessaie demain.');
      if (open >= V.MAX_OPEN || (await pendingBytes(user.id)) + size > pendingLimit()) tooManyPending();
    }
    if (storage === 'db' && (await V.storageUsed(ctx)) + size > config.videoStorageBytes) await storageFull();
  }

  // Envoi pendant la préparation : la place réservée grandit avec les morceaux réellement reçus
  async function reserve(user, v, need) {
    const { changes } = await db.run(
      `UPDATE videos SET size = ? WHERE id = ? AND complete = 0 AND size < ?
         AND (SELECT COALESCE(SUM(x.size), 0) FROM videos x WHERE x.id != ? AND x.storage = 'db') + ? <= ?
         AND (? = 1 OR (SELECT COALESCE(SUM(y.size), 0) FROM videos y WHERE y.owner_id = ? AND y.id != ? AND ${V.unused('y')}) + ? <= ?)`,
      need, v.id, need, v.id, need, config.videoStorageBytes, user.is_admin ? 1 : 0, user.id, v.id, need, pendingLimit(),
    );
    if (changes) return;
    const now = await db.get('SELECT size FROM videos WHERE id = ? AND complete = 0', v.id);
    if (!now) fail(404, 'Envoi introuvable.');
    if (now.size >= need) return; // un autre morceau l'a déjà réservée
    if ((await V.storageUsed(ctx)) - now.size + need > config.videoStorageBytes) await storageFull();
    tooManyPending();
  }

  // 1. Ouverture : taille, durée, format, et image d'aperçu
  r.post('/videos', single('poster'), async (req, res) => {
    const b = req.body || {};
    const mime = String(b.mime || '').split(';')[0].trim().toLowerCase();
    // Envoi pendant la préparation : la taille finale n'est connue qu'à la fin. L'espace est réservé
    // d'après l'estimation (au moins 1 Mo), puis vérifié à nouveau avec la taille réelle.
    const streaming = ['1', 'true'].includes(String(b.streaming));
    const max = V.maxBytes(ctx);
    const size = streaming ? Math.round(Math.min(Math.max(Number(b.estimate) || max / 2, V.CHUNK), max)) : Number(b.size);
    const duration = Number(b.duration);
    const width = Math.round(Number(b.width)) || null;
    const height = Math.round(Number(b.height)) || null;
    if (!V.TYPES[mime]) fail(400, 'Format de vidéo non pris en charge (MP4, MOV ou WebM).');
    if (!Number.isSafeInteger(size) || size < 1000) fail(400, 'Vidéo invalide.');
    if (size > max) fail(413, `Vidéo trop lourde : ${Math.round(max / 1048576)} Mo maximum.`);
    if (!Number.isFinite(duration) || duration <= 0) fail(400, 'Durée de la vidéo illisible.');
    if (duration > config.videoMaxSeconds + 1) fail(400, `Vidéo trop longue : ${Math.round(config.videoMaxSeconds / 60)} min au maximum.`);
    await V.cleanup(ctx);
    await releaseAbandoned(req.user, size);
    // Envoi direct vers Cloudflare R2 : téléphone qui sait le faire, R2 réglé, joignable et pas
    // plein. Sinon (ou si R2 ne répond pas), la vidéo est rangée dans la base, comme avant.
    let direct = !streaming && ['1', 'true'].includes(String(b.direct)) && (await V.r2Room(ctx, size));
    await refuseIfNoRoom(req.user, size, direct ? 'r2' : 'db');
    const id = V.newId();
    const key = V.r2Key(id, mime);
    let uploadId = null;
    if (direct) {
      try {
        uploadId = await ctx.r2.createUpload(key, V.contentType(mime));
        V.countR2(ctx, 1);
      } catch {
        direct = false;
        await refuseIfNoRoom(req.user, size, 'db');
      }
    }
    let poster = null;
    try {
      if (req.file) poster = await saveImage(ctx, req.file);
    } catch (err) {
      if (uploadId) await V.trashR2(ctx, key, uploadId);
      throw err;
    }
    // En envoi pendant la préparation : 0 morceau annoncé (taille fixée à la finalisation) ;
    // la taille notée d'ici là est la place réservée, comptée dans l'espace occupé
    const chunkSize = direct ? ctx.r2.PART : V.CHUNK;
    const chunks = streaming ? 0 : Math.ceil(size / chunkSize);
    // Limites vérifiées dans la même requête que l'enregistrement : des ouvertures envoyées toutes
    // en même temps ne passent pas à travers
    const { changes } = await db.run(
      `INSERT INTO videos (id, owner_id, mime, size, duration, width, height, poster, chunks, complete, created_at, storage, upload_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?
       WHERE (SELECT COALESCE(SUM(size), 0) FROM videos WHERE ${direct ? V.IN_R2 : V.IN_DB}) + ? <= ?
         AND (? = 1 OR (
           (SELECT COUNT(*) FROM videos WHERE owner_id = ? AND created_at > ?) < ?
           AND (SELECT COUNT(*) FROM videos WHERE owner_id = ? AND complete = 0) < ?
           AND (SELECT COALESCE(SUM(y.size), 0) FROM videos y WHERE y.owner_id = ? AND ${V.unused('y')}) + ? <= ?))`,
      id, req.user.id, mime, size, duration, width, height, poster, chunks, Date.now(), direct ? 'r2' : 'db', uploadId,
      size, direct ? ctx.r2.maxBytes : config.videoStorageBytes,
      req.user.is_admin ? 1 : 0,
      req.user.id, Date.now() - 24 * 3600 * 1000, V.PER_DAY,
      req.user.id, V.MAX_OPEN,
      req.user.id, size, pendingLimit(),
    );
    if (!changes) {
      if (poster) await deleteUploads(ctx, [poster]);
      if (uploadId) await V.trashR2(ctx, key, uploadId);
      await refuseIfNoRoom(req.user, size, direct ? 'r2' : 'db');
      if (direct) fail(503, 'Envoi momentanément impossible. Réessaie dans un instant.'); // R2 rempli entre-temps
      tooManyPending();
    }
    // Envoi direct : une adresse signée par partie (valable 3 h ; renouvelée par GET …/urls)
    res.status(201).json(direct ? { id, chunkSize, chunks, direct: true, urls: ctx.r2.partUrls(key, uploadId, chunks) } : { id, chunkSize, chunks });
  });

  // Envoi direct repris : adresses renouvelées, et parties déjà reçues par R2 (0, 1, 2…)
  const r2Unavailable = () => fail(503, 'Envoi momentanément impossible. Réessaie dans un instant.');
  const partSize = (v, n) => (n < v.chunks ? ctx.r2.PART : v.size - (v.chunks - 1) * ctx.r2.PART);
  r.get('/videos/:id/urls', async (req, res) => {
    const v = await db.get("SELECT id, mime, size, chunks, upload_id FROM videos WHERE id = ? AND owner_id = ? AND complete = 0 AND storage = 'r2'", String(req.params.id), req.user.id);
    if (!v?.upload_id || !ctx.r2) fail(404, 'Envoi introuvable.');
    const key = V.r2Key(v.id, v.mime);
    let parts;
    try {
      parts = await ctx.r2.listParts(key, v.upload_id);
      V.countR2(ctx, 1);
    } catch (err) {
      if (err.status === 404) fail(404, 'Envoi introuvable.');
      r2Unavailable();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      urls: ctx.r2.partUrls(key, v.upload_id, v.chunks),
      have: parts.filter((p) => p.n <= v.chunks && p.size === partSize(v, p.n)).map((p) => p.n - 1),
    });
  });

  // Fin d'un envoi direct : toutes les parties sont dans R2 (bonnes tailles), la vidéo y est
  // assemblée, et son début est vérifié (une vraie vidéo, pas un autre fichier)
  async function completeR2(v) {
    const { r2 } = ctx;
    if (!r2) r2Unavailable();
    const key = V.r2Key(v.id, v.mime);
    let parts = null;
    try {
      parts = await r2.listParts(key, v.upload_id);
      V.countR2(ctx, 1);
    } catch (err) {
      if (err.status !== 404) r2Unavailable();
      // Envoi déjà assemblé (réponse perdue en route) : la vidéo entière est-elle là ?
      const size = await r2.headObject(key).catch(r2Unavailable);
      V.countR2(ctx, 0, 1);
      if (size !== v.size) fail(404, 'Envoi introuvable.');
    }
    if (parts) {
      const byN = new Map(parts.map((p) => [p.n, p]));
      const all = Array.from({ length: v.chunks }, (_, i) => byN.get(i + 1)).filter((p) => p && p.size === partSize(v, p.n));
      if (all.length !== v.chunks) fail(409, 'Envoi incomplet : la vidéo n’a pas été entièrement reçue.');
      await r2.completeUpload(key, v.upload_id, all).catch(r2Unavailable);
      V.countR2(ctx, 1 + v.chunks);
    }
    const head = await r2.getRange(key, 0, Math.min(v.size, 64 * 1024) - 1).catch(r2Unavailable);
    V.countR2(ctx, 0, 1);
    if (!V.looksLikeVideo(head)) {
      await V.removeVideo(ctx, v.id);
      fail(400, 'Ce fichier n’est pas une vidéo lisible.');
    }
    await db.run('UPDATE videos SET complete = 1, upload_id = NULL WHERE id = ?', v.id);
  }

  // 2. Morceaux (corps binaire brut, 1 Mo chacun)
  r.put('/videos/:id/chunks/:idx', express.raw({ type: () => true, limit: V.CHUNK + 1024 }), async (req, res) => {
    const idx = Number(req.params.idx);
    const v = await db.get('SELECT * FROM videos WHERE id = ? AND owner_id = ?', String(req.params.id), req.user.id);
    if (!v || v.complete || v.storage !== 'db') fail(404, 'Envoi introuvable.');
    const streaming = v.chunks === 0;
    const last = streaming ? Math.ceil(V.maxBytes(ctx) / V.CHUNK) : v.chunks;
    if (!Number.isInteger(idx) || idx < 0 || idx >= last) fail(400, 'Morceau invalide.');
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (streaming) {
      // Taille vérifiée à la finalisation (tous les morceaux font 1 Mo, sauf le dernier)
      if (data.length < 1 || data.length > V.CHUNK) fail(400, 'Morceau incomplet : renvoie-le.');
    } else {
      const expected = idx === v.chunks - 1 ? v.size - idx * V.CHUNK : V.CHUNK;
      if (data.length !== expected) fail(400, 'Morceau incomplet : renvoie-le.');
    }
    if (idx === 0 && !V.looksLikeVideo(data)) fail(400, 'Ce fichier n’est pas une vidéo lisible.');
    if (streaming && idx * V.CHUNK + data.length > v.size) await reserve(req.user, v, idx * V.CHUNK + data.length);
    // Plus aucun morceau une fois la vidéo terminée ou annulée
    const { changes } = await db.run(
      'INSERT OR REPLACE INTO video_chunks (video_id, idx, data) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM videos WHERE id = ? AND complete = 0)',
      v.id, idx, data, v.id,
    );
    if (!changes) fail(404, 'Envoi introuvable.');
    res.json({ ok: true });
  });

  // 3. Finalisation : tous les morceaux sont arrivés
  r.post('/videos/:id/complete', async (req, res) => {
    const v = await db.get('SELECT * FROM videos WHERE id = ? AND owner_id = ?', String(req.params.id), req.user.id);
    if (!v) fail(404, 'Envoi introuvable.');
    if (v.storage === 'r2') {
      if (!v.complete) await completeR2(v);
    } else if (v.chunks === 0) {
      // Envoi pendant la préparation : la taille finale arrive maintenant, tout est vérifié
      const size = Number(req.body?.size);
      if (!Number.isSafeInteger(size) || size < 1000) fail(400, 'Vidéo invalide.');
      if (size > V.maxBytes(ctx)) fail(413, `Vidéo trop lourde : ${Math.round(V.maxBytes(ctx) / 1048576)} Mo maximum.`);
      const chunks = Math.ceil(size / V.CHUNK);
      const got = await db.get(
        'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS bytes, MAX(idx) AS last, SUM(CASE WHEN idx < ? AND LENGTH(data) != ? THEN 1 ELSE 0 END) AS short FROM video_chunks WHERE video_id = ?',
        chunks - 1, V.CHUNK, v.id,
      );
      if (got.n !== chunks || got.bytes !== size || got.last !== chunks - 1 || got.short) fail(409, 'Envoi incomplet : la vidéo n’a pas été entièrement reçue.');
      // Espace du cercle : vérifié avec la taille réelle (la place réservée par cette vidéo est déduite)
      if ((await V.storageUsed(ctx)) - v.size + size > config.videoStorageBytes) {
        await V.removeVideo(ctx, v.id);
        await storageFull();
      }
      await db.run('UPDATE videos SET size = ?, chunks = ?, complete = 1 WHERE id = ?', size, chunks, v.id);
      await db.run('DELETE FROM video_chunks WHERE video_id = ? AND idx >= ?', v.id, chunks);
      v.size = size;
    } else {
      const { n } = await db.get('SELECT COUNT(*) AS n FROM video_chunks WHERE video_id = ?', v.id);
      if (n !== v.chunks) fail(409, 'Envoi incomplet : la vidéo n’a pas été entièrement reçue.');
      await db.run('UPDATE videos SET complete = 1 WHERE id = ?', v.id);
    }
    // Fiche technique envoyée par le téléphone (méthode, format d'origine, contrôle) : diagnostic
    const meta = req.body?.meta && typeof req.body.meta === 'object' ? JSON.stringify(req.body.meta).slice(0, 3000) : null;
    if (meta) await db.run('UPDATE videos SET meta = ? WHERE id = ?', meta, v.id);
    res.json({ video: { id: v.id, url: V.videoUrl(v.id, V.TYPES[v.mime], v.storage), poster: v.poster, width: v.width, height: v.height, duration: v.duration, size: v.size } });
  });

  // Annuler un envoi (avant publication ou envoi en message)
  r.delete('/videos/:id', async (req, res) => {
    const v = await db.get(
      `SELECT id FROM videos WHERE id = ? AND owner_id = ?
         AND id NOT IN (SELECT video_id FROM posts WHERE video_id IS NOT NULL)
         AND id NOT IN (SELECT video_id FROM stories WHERE video_id IS NOT NULL)
         AND id NOT IN (SELECT video_id FROM messages WHERE video_id IS NOT NULL)
         AND id NOT IN (SELECT video_id FROM chat_messages WHERE video_id IS NOT NULL)`,
      String(req.params.id), req.user.id,
    );
    if (v) await V.removeVideo(ctx, v.id);
    res.json({ ok: true });
  });

  return r;
};

// Vidéo jointe à une publication, une story ou un message : vérifiée (auteur, envoi terminé, pas
// déjà utilisée ailleurs)
module.exports.attachVideo = async function attachVideo(ctx, user, id) {
  if (!id) return null;
  const v = await ctx.db.get(
    `SELECT * FROM videos WHERE id = ? AND owner_id = ? AND complete = 1
       AND id NOT IN (SELECT video_id FROM posts WHERE video_id IS NOT NULL)
       AND id NOT IN (SELECT video_id FROM stories WHERE video_id IS NOT NULL)
       AND id NOT IN (SELECT video_id FROM messages WHERE video_id IS NOT NULL)
       AND id NOT IN (SELECT video_id FROM chat_messages WHERE video_id IS NOT NULL)`,
    String(id), user.id,
  );
  if (!v) fail(400, 'La vidéo n’a pas été entièrement envoyée. Réessaie.');
  return v;
};

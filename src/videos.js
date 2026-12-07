'use strict';
// Vidéos, compatibles avec un hébergement gratuit :
// - Vercel refuse les requêtes et réponses de plus de 4,5 Mo : la vidéo (d'origine, jamais
//   recompressée) est envoyée en morceaux de 1 Mo, et diffusée par morceaux (gardés par le CDN
//   de Vercel) ou par plages d'octets (« Range »), comme le demandent Safari et Chrome ;
// - les morceaux sont rangés dans la base (Turso), comme les photos ;
// - un plafond global protège l'espace gratuit de la base (VIDEO_STORAGE_MB).
const crypto = require('node:crypto');

const CHUNK = 1024 * 1024; // 1 Mo par morceau stocké
// Poids maximal d'une vidéo : config.videoMaxBytes (VIDEO_MAX_MB, 250 Mo par défaut). Les vidéos sont
// publiées telles que filmées, en qualité d'origine (une minute en 4K à 30 i/s pèse ~170 Mo).
const maxBytes = (ctx) => ctx.config.videoMaxBytes || 250 * 1024 * 1024;
const RESPONSE_CAP = 3 * CHUNK; // 3 Mo par réponse au plus (limite de Vercel : 4,5 Mo)
const PER_DAY = 30; // vidéos envoyées par compte et par 24 h
const MAX_OPEN = 4; // envois en cours en même temps, par compte
const PENDING_VIDEOS = 3; // place qu'un compte peut occuper sans rien publier : 3 vidéos de poids maximal
// Vidéo (alias a) pas encore utilisée : ni publiée, ni en story, ni envoyée en message (privé ou groupe)
const unused = (a) => `${a}.id NOT IN (SELECT video_id FROM posts WHERE video_id IS NOT NULL)
  AND ${a}.id NOT IN (SELECT video_id FROM stories WHERE video_id IS NOT NULL)
  AND ${a}.id NOT IN (SELECT video_id FROM messages WHERE video_id IS NOT NULL)
  AND ${a}.id NOT IN (SELECT video_id FROM chat_messages WHERE video_id IS NOT NULL)`;
// Vidéo (alias a) envoyée en message privé ou dans un groupe : jamais servie par l'adresse publique
const IN_MESSAGE = (a) => `(EXISTS(SELECT 1 FROM messages WHERE video_id = ${a}.id) OR EXISTS(SELECT 1 FROM chat_messages WHERE video_id = ${a}.id))`;
const TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mp4', 'video/webm': 'webm' };

const newId = () => crypto.randomBytes(16).toString('hex');
const videoUrl = (id, ext) => `/media/v/${id}.${ext}`;
const idFromUrl = (url) => (typeof url === 'string' && /^\/media\/v\/([a-f0-9]{32})\.(mp4|webm)$/.exec(url)?.[1]) || null;

// Signature du fichier : MP4 / QuickTime (première boîte « ftyp », ou, pour certains fichiers
// QuickTime d'iPhone et d'appareils photo, « wide », « moov », « mdat », « free »…) ou WebM (EBML)
const MP4_FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'uuid']);
function looksLikeVideo(buf) {
  if (!buf || buf.length < 12) return false;
  if (MP4_FIRST_BOXES.has(buf.subarray(4, 8).toString('latin1'))) return true;
  return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
}

// Place occupée par les vidéos terminées (octets)
async function storageUsed(ctx) {
  const { bytes } = await ctx.db.get('SELECT COALESCE(SUM(size), 0) AS bytes FROM videos');
  return bytes;
}

// Ménage : envois ouverts sans aucun morceau (30 min), envois abandonnés (6 h) et vidéos jamais
// publiées ni envoyées en message (24 h)
async function cleanup(ctx) {
  const now = Date.now();
  const stale = await ctx.db.all(
    `SELECT id, poster FROM videos
     WHERE (complete = 0 AND created_at < ?)
        OR (complete = 0 AND created_at < ? AND NOT EXISTS (SELECT 1 FROM video_chunks c WHERE c.video_id = videos.id))
        OR (complete = 1 AND created_at < ? AND ${unused('videos')})
     LIMIT 50`,
    now - 6 * 3600 * 1000, now - 30 * 60 * 1000, now - 24 * 3600 * 1000,
  );
  for (const v of stale) await removeVideo(ctx, v.id);
  // Photos envoyées pour une publication jamais publiée (owner_id n'est effacé qu'à la publication)
  await ctx.db.run('DELETE FROM media WHERE owner_id IS NOT NULL AND created_at < ?', now - 24 * 3600 * 1000);
}

async function removeVideo(ctx, id) {
  if (!id) return;
  const row = await ctx.db.get('SELECT poster, chunks, size FROM videos WHERE id = ?', id);
  const n = Math.max(row?.chunks || 0, Math.ceil((row?.size || 0) / CHUNK), Math.ceil(maxBytes(ctx) / CHUNK));
  if (ctx.videoCache) for (let i = 0; i < n; i++) ctx.videoCache.delete(`${id}:${i}`);
  await ctx.db.run('DELETE FROM video_chunks WHERE video_id = ?', id);
  await ctx.db.run('DELETE FROM videos WHERE id = ?', id);
  if (row?.poster) require('./uploads').deleteUpload(ctx, row.poster);
}

// Durée de vie des vidéos publiées (config.videoTtlHours) : 0 par défaut, elles sont gardées tant
// que leur auteur ne les supprime pas. Avec une durée (VIDEO_TTL_HOURS), la publication et la vidéo
// sont effacées définitivement à son terme. Vérifié au plus une fois par minute.
const ttlMs = (ctx) => (ctx.config.videoTtlHours > 0 ? ctx.config.videoTtlHours * 3600 * 1000 : 0);
const lastPurge = new WeakMap();
async function purgeExpired(ctx, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - (lastPurge.get(ctx.db) || 0) < 60 * 1000) return 0;
  lastPurge.set(ctx.db, now);
  if (!ttlMs(ctx)) {
    await cleanup(ctx); // vidéos gardées : seulement le ménage des envois abandonnés
    return 0;
  }
  const rows = await ctx.db.all(
    'SELECT id, image, video_id FROM posts WHERE video_id IS NOT NULL AND created_at < ? LIMIT 25',
    now - ttlMs(ctx),
  );
  const { deletePost } = require('./accounts');
  const { deleteUpload } = require('./uploads');
  for (const p of rows) {
    const media = await deletePost(ctx, p.id);
    await removeVideo(ctx, p.video_id); // morceaux, fiche et image d'aperçu
    for (const url of media) if (!idFromUrl(url)) deleteUpload(ctx, url);
  }
  await cleanup(ctx);
  return rows.length;
}

// Fin de vie d'une vidéo publiée (null : gardée)
const expiresAt = (ctx, createdAt) => (ttlMs(ctx) ? createdAt + ttlMs(ctx) : null);

// Plages d'octets d'une vidéo terminée (lecture, avance rapide) : une réponse ne dépasse jamais
// 3 Mo, le lecteur demande la suite de lui-même
async function sendRange(ctx, cache, req, res, id, size) {
  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') || '');
  if (range) {
    if (range[1] === '' && range[2] !== '') {
      start = Math.max(0, size - Number(range[2])); // « bytes=-500 » : les 500 derniers octets
    } else {
      start = Number(range[1] || 0);
      if (range[2] !== '') end = Math.min(end, Number(range[2]));
    }
    if (start >= size || start > end) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
  }
  end = Math.min(end, start + RESPONSE_CAP - 1);
  const first = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  const parts = [];
  const missing = [];
  for (let i = first; i <= last; i++) {
    const hit = cache?.get(`${id}:${i}`);
    parts[i - first] = hit ? hit.data : null;
    if (!hit) missing.push(i);
  }
  if (missing.length) {
    const rows = await ctx.db.all(
      `SELECT idx, data FROM video_chunks WHERE video_id = ? AND idx IN (${missing.map(() => '?').join(',')})`,
      id, ...missing,
    );
    for (const r of rows) {
      const data = Buffer.from(r.data);
      parts[r.idx - first] = data;
      cache?.set(`${id}:${r.idx}`, { data });
    }
  }
  if (parts.some((p) => !p)) return res.status(500).end();
  const buf = Buffer.concat(parts).subarray(start - first * CHUNK, end - first * CHUNK + 1);
  const partial = Boolean(range) || end < size - 1;
  res.status(partial ? 206 : 200);
  if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.setHeader('Content-Length', buf.length);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

// Vidéos publiques (publications, stories). Une vidéo envoyée en message privé n'est jamais servie
// ici : elle passe par /media/dm, réservé aux deux personnes de la conversation.
function videoHandler(ctx) {
  // Morceaux les plus regardés gardés en mémoire : démarrage plus rapide des vidéos
  const { MediaCache } = require('./uploads');
  const cache = new MediaCache(64 * 1024 * 1024);
  ctx.videoCache = cache;

  async function sendChunk(id, idx, req, res, next) {
    const v = await ctx.db.get(
      `SELECT v.chunks, v.size, p.created_at AS posted_at, s.expires_at AS story_expires,
              ${IN_MESSAGE('v')} AS dm
       FROM videos v LEFT JOIN posts p ON p.video_id = v.id LEFT JOIN stories s ON s.video_id = v.id
       WHERE v.id = ? AND v.complete = 1`,
      id,
    );
    if (!v || v.dm || idx >= v.chunks) return next();
    // Fin de vie : durée de vie de la publication (gardée : 30 jours de cache, renouvelés), fin de la
    // story ; vidéo pas encore publiée : 1 h
    const end = v.posted_at ? expiresAt(ctx, v.posted_at) ?? Date.now() + 30 * 86400 * 1000 : v.story_expires || Date.now() + 3600 * 1000;
    if (end <= Date.now()) return next();
    const key = `${id}:${idx}`;
    let data = cache.get(key)?.data;
    if (!data) {
      const row = await ctx.db.get('SELECT data FROM video_chunks WHERE video_id = ? AND idx = ?', id, idx);
      if (!row) return next();
      data = Buffer.from(row.data);
      cache.set(key, { data });
    }
    // Gardé en cache (navigateur et réseau de Vercel) jusqu'à l'effacement de la vidéo, pas plus
    const ttl = Math.max(60, Math.floor((end - Date.now()) / 1000));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', data.length);
    res.setHeader('X-Video-Size', String(v.size)); // taille totale : lecture en ligne assemblée par le téléphone (sw.js)
    res.setHeader('Cache-Control', `public, max-age=${ttl}, immutable`);
    res.setHeader('CDN-Cache-Control', `public, max-age=${ttl}`);
    res.setHeader('Vercel-CDN-Cache-Control', `public, max-age=${ttl}`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // Morceau seul (1 Mo) : le téléphone télécharge la vidéo entière d'avance, en parallèle,
    // et le réseau de Vercel garde ces morceaux en mémoire tant que la vidéo existe.
    const mc = /^\/([a-f0-9]{32})\/(\d{1,3})\.bin$/.exec(req.path);
    if (mc) return sendChunk(mc[1], Number(mc[2]), req, res, next);
    const m = /^\/([a-f0-9]{32})\.(mp4|webm)$/.exec(req.path);
    if (!m) return next();
    const v = await ctx.db.get(
      `SELECT v.mime, v.size, p.created_at AS posted_at, s.expires_at AS story_expires, ${IN_MESSAGE('v')} AS dm
       FROM videos v LEFT JOIN posts p ON p.video_id = v.id LEFT JOIN stories s ON s.video_id = v.id WHERE v.id = ? AND v.complete = 1`,
      m[1],
    );
    // Vidéo expirée (publication ou story) : plus jamais diffusée, même avant le ménage
    const lifeEnd = v?.posted_at ? expiresAt(ctx, v.posted_at) : v?.story_expires || null;
    if (!v || v.dm || (lifeEnd && lifeEnd <= Date.now())) return next();
    const type = v.mime === 'video/webm' ? 'video/webm' : 'video/mp4';
    res.setHeader('Content-Type', type);
    res.setHeader('Accept-Ranges', 'bytes');
    // Gardée par le navigateur une journée au plus (moins si la vidéo s'efface avant)
    res.setHeader('Cache-Control', `private, max-age=${ttlMs(ctx) ? Math.min(86400, ttlMs(ctx) / 1000) : 86400}`);
    // Le CDN de Vercel ne garde pas ces réponses partielles (chaque plage est différente) ;
    // le navigateur, lui, les garde en cache.
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return sendRange(ctx, cache, req, res, m[1], v.size);
  };
}

// Vidéos des messages privés (et leur image d'aperçu) : servies seulement à l'expéditeur et au
// destinataire (dans un groupe : à ses membres arrivés avant le message), ou à l'administration si le
// message a été signalé. Jamais gardées par le réseau de Vercel ; le navigateur les garde un jour,
// pour ce compte seulement.
const dmVideoUrl = (id, ext) => `/media/dm/${id}.${ext}`;
const dmPosterUrl = (id) => `/media/dm/${id}.jpg`;
function dmVideoHandler(ctx) {
  // Membre d'un groupe qui voit ce message (arrivé avant lui, pas exclu, pas caché par un blocage)
  const MEMBER_SEES = `EXISTS (SELECT 1 FROM chat_members gm WHERE gm.group_id = c.group_id AND gm.user_id = ? AND gm.role != 'out' AND gm.since_id < c.id)
    AND c.sender_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)`;

  // Photo envoyée en message (/media/dm/m/<message>.<ext>) ou dans un groupe (/media/dm/g/<message>.<ext>) :
  // mêmes règles que les vidéos
  async function sendImage(messageId, group, req, res, next) {
    let msg;
    let allowed;
    if (group) {
      msg = await ctx.db.get('SELECT id, image FROM chat_messages WHERE id = ? AND image IS NOT NULL AND deleted_at IS NULL', messageId);
      if (!msg) return next();
      const me = req.user.id;
      allowed = Boolean(await ctx.db.get(`SELECT 1 FROM chat_messages c WHERE c.id = ? AND ${MEMBER_SEES}`, msg.id, me, me, me))
        || (req.user.is_admin && (await ctx.db.get("SELECT 1 FROM reports WHERE target_type = 'groupmsg' AND target_id = ? AND resolved_at IS NULL LIMIT 1", msg.id)));
    } else {
      msg = await ctx.db.get('SELECT id, sender_id, recipient_id, image FROM messages WHERE id = ? AND image IS NOT NULL AND deleted_at IS NULL', messageId);
      if (!msg) return next();
      allowed = msg.sender_id === req.user.id || msg.recipient_id === req.user.id
        || (req.user.is_admin && (await ctx.db.get("SELECT 1 FROM reports WHERE target_type = 'message' AND target_id = ? AND resolved_at IS NULL LIMIT 1", msg.id)));
    }
    if (!allowed) return next();
    const pm = /^\/media\/([a-f0-9]{32})\.(jpg|png|gif|webp)$/.exec(msg.image);
    const row = pm && (await ctx.db.get('SELECT mime, data FROM media WHERE id = ?', pm[1]));
    if (!row) return next();
    const data = Buffer.from(row.data);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Vary', 'Cookie');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Content-Length', data.length);
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const mi = /^\/(m|g)\/(\d{1,12})\.(jpg|png|gif|webp)$/.exec(req.path);
    if (mi && req.user) return sendImage(Number(mi[2]), mi[1] === 'g', req, res, next);
    const m = /^\/([a-f0-9]{32})\.(mp4|webm|jpg)$/.exec(req.path);
    if (!m || !req.user) return next();
    const v = await ctx.db.get('SELECT id, mime, size, poster FROM videos WHERE id = ? AND complete = 1', m[1]);
    if (!v) return next();
    // Une des deux personnes d'une conversation où la vidéo a été envoyée, un membre du groupe où
    // elle l'a été, ou l'administration si l'un de ces messages fait l'objet d'un signalement ouvert
    const me = req.user.id;
    const party = (await ctx.db.get('SELECT 1 FROM messages WHERE video_id = ? AND (sender_id = ? OR recipient_id = ?) LIMIT 1', v.id, me, me))
      || (await ctx.db.get(`SELECT 1 FROM chat_messages c WHERE c.video_id = ? AND c.deleted_at IS NULL AND ${MEMBER_SEES} LIMIT 1`, v.id, me, me, me));
    const reported = !party && req.user.is_admin && (await ctx.db.get(
      `SELECT 1 FROM reports r JOIN messages msg ON msg.id = r.target_id
       WHERE r.target_type = 'message' AND r.resolved_at IS NULL AND msg.video_id = ?
       UNION ALL
       SELECT 1 FROM reports r JOIN chat_messages c ON c.id = r.target_id
       WHERE r.target_type = 'groupmsg' AND r.resolved_at IS NULL AND c.video_id = ? LIMIT 1`,
      v.id, v.id,
    ));
    if (!party && !reported) return next();
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Vary', 'Cookie');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (m[2] === 'jpg') {
      const pm = typeof v.poster === 'string' && /^\/media\/([a-f0-9]{32})\.(jpg|png|gif|webp)$/.exec(v.poster);
      const row = pm && (await ctx.db.get('SELECT mime, data FROM media WHERE id = ?', pm[1]));
      if (!row) return next();
      const data = Buffer.from(row.data);
      res.setHeader('Content-Type', row.mime);
      res.setHeader('Content-Length', data.length);
      return res.end(req.method === 'HEAD' ? undefined : data);
    }
    res.setHeader('Content-Type', v.mime === 'video/webm' ? 'video/webm' : 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    return sendRange(ctx, ctx.videoCache, req, res, v.id, v.size);
  };
}

module.exports = { purgeExpired, expiresAt, CHUNK, maxBytes, PER_DAY, MAX_OPEN, PENDING_VIDEOS, unused, TYPES, newId, videoUrl, idFromUrl, looksLikeVideo, storageUsed, cleanup, removeVideo, videoHandler, dmVideoHandler, dmVideoUrl, dmPosterUrl };

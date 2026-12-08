'use strict';
// Vidéos, compatibles avec un hébergement gratuit :
// - Vercel refuse les requêtes et réponses de plus de 4,5 Mo : la vidéo (d'origine, jamais
//   recompressée) est envoyée en morceaux de 1 Mo, et diffusée par morceaux (gardés par le CDN
//   de Vercel) ou par plages d'octets (« Range »), comme le demandent Safari et Chrome ;
// - les morceaux sont rangés dans la base (Turso), comme les photos ;
// - un plafond global protège l'espace gratuit de la base (VIDEO_STORAGE_MB).
// Avec Cloudflare R2 (src/r2.js), les nouvelles vidéos vont dans R2 : envoyées et lues directement,
// sans passer par Vercel ni par la base (colonne storage = 'r2'). Les autres restent lisibles comme
// avant, et l'administration peut les déplacer dans R2 (moveToR2).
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
// Adresse publique : /media/v (morceaux dans la base) ou /media/r (Cloudflare R2)
const videoUrl = (id, ext, storage) => `/media/${storage === 'r2' ? 'r' : 'v'}/${id}.${ext}`;
const idFromUrl = (url) => (typeof url === 'string' && /^\/media\/[vr]\/([a-f0-9]{32})\.(mp4|webm)$/.exec(url)?.[1]) || null;
const contentType = (mime) => (mime === 'video/webm' ? 'video/webm' : 'video/mp4');
const r2Key = (id, mime) => `videos/${id}.${TYPES[mime] || 'mp4'}`;

// Signature du fichier : MP4 / QuickTime (première boîte « ftyp », ou, pour certains fichiers
// QuickTime d'iPhone et d'appareils photo, « wide », « moov », « mdat », « free »…) ou WebM (EBML)
const MP4_FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'uuid']);
function looksLikeVideo(buf) {
  if (!buf || buf.length < 12) return false;
  if (MP4_FIRST_BOXES.has(buf.subarray(4, 8).toString('latin1'))) return true;
  return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
}

// Place occupée dans la base par les vidéos (octets, envois en cours compris)
const IN_DB = "storage = 'db'";
async function storageUsed(ctx) {
  const { bytes } = await ctx.db.get(`SELECT COALESCE(SUM(size), 0) AS bytes FROM videos WHERE ${IN_DB}`);
  return bytes;
}

// ---------------------------------------------------------------------------
// Cloudflare R2
// ---------------------------------------------------------------------------
// Place occupée dans R2 : vidéos rangées là, envois en cours et déplacements en cours
const IN_R2 = "(storage = 'r2' OR upload_id IS NOT NULL)";
async function r2Used(ctx) {
  const { bytes } = await ctx.db.get(`SELECT COALESCE(SUM(size), 0) AS bytes FROM videos WHERE ${IN_R2}`);
  return bytes;
}

// Opérations R2 du mois faites ou signées par le serveur (classe A : écritures, 1 million gratuites ;
// classe B : lectures, 10 millions gratuites). Les lectures des téléphones, directes, n'y sont pas.
const month = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
function countR2(ctx, a = 0, b = 0) {
  const m = month();
  const add = (k, n) =>
    ctx.db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + CAST(excluded.value AS INTEGER)',
      `r2:${k}:${m}`, String(n),
    );
  return Promise.all([a && add('a', a), b && add('b', b)]).catch(() => {});
}
async function r2Ops(ctx) {
  const m = month();
  const rows = await ctx.db.all('SELECT key, value FROM settings WHERE key IN (?, ?)', `r2:a:${m}`, `r2:b:${m}`);
  const get = (k) => Number(rows.find((r) => r.key === `r2:${k}:${m}`)?.value || 0);
  return { a: get('a'), b: get('b') };
}

// R2 peut-il recevoir une vidéo de cette taille ? (réglé, disponible, sous ses plafonds)
async function r2Room(ctx, size) {
  const r2 = ctx.r2;
  if (!r2 || !r2.ready()) return false;
  if ((await r2Used(ctx)) + size > r2.maxBytes) return false;
  return (await r2Ops(ctx)).a < r2.maxOpsA;
}

// Fichier R2 à effacer (ou envoi à abandonner) : noté, puis effacé par flushTrash, qui réessaie
// jusqu'à confirmation de R2
async function trashR2(ctx, key, uploadId = '') {
  await ctx.db.run('INSERT OR IGNORE INTO r2_trash (key, upload_id, tries, next_at) VALUES (?, ?, 0, 0)', key, uploadId || '');
}
async function flushTrash(ctx, limit = 10) {
  if (!ctx.r2) return 0;
  const rows = await ctx.db.all('SELECT key, upload_id, tries FROM r2_trash WHERE next_at <= ? ORDER BY next_at LIMIT ?', Date.now(), limit);
  let done = 0;
  await Promise.all(
    rows.map(async (t) => {
      try {
        const op = t.upload_id ? ctx.r2.abortUpload(t.key, t.upload_id) : ctx.r2.deleteObject(t.key);
        await op.catch((err) => {
          if (err.status !== 404) throw err; // déjà effacé
        });
        await ctx.db.run('DELETE FROM r2_trash WHERE key = ? AND upload_id = ?', t.key, t.upload_id);
        done++;
      } catch {
        // Nouvel essai plus tard : 1 min, 2 min, 4 min… jusqu'à 6 h d'écart
        const wait = Math.min(6 * 3600 * 1000, 60 * 1000 * 2 ** Math.min(t.tries, 12));
        await ctx.db.run('UPDATE r2_trash SET tries = tries + 1, next_at = ? WHERE key = ? AND upload_id = ?', Date.now() + wait, t.key, t.upload_id);
      }
    }),
  );
  return done;
}

// Adresse de lecture R2 d'une vidéo publique : la même pour tous pendant 3 h (gardée en cache par
// les navigateurs et le réseau de Vercel), valable au moins 6 h
const PUBLIC_WINDOW = 3 * 3600 * 1000;
const PUBLIC_TTL = 9 * 3600;
const publicR2Url = (ctx, v) => ctx.r2.presignGet(r2Key(v.id, v.mime), { ttl: PUBLIC_TTL, window: PUBLIC_WINDOW });

// Morceau de 1 Mo d'une vidéo rangée dans R2, lu par le serveur (téléphone sans lecture directe)
async function r2Chunk(ctx, v, idx) {
  const start = idx * CHUNK;
  const data = await ctx.r2.getRange(r2Key(v.id, v.mime), start, Math.min(v.size, start + CHUNK) - 1);
  countR2(ctx, 0, 1);
  return data;
}

// Déplacement des vidéos de la base vers R2 (administration), par étapes de quelques secondes :
// chaque appel avance, partie par partie (8 Mo), et reprend là où le précédent s'est arrêté.
// La vidéo reste lue depuis la base jusqu'à la bascule, puis ses morceaux quittent la base.
async function moveToR2(ctx, { budgetMs = 8000 } = {}) {
  const { db, r2 } = ctx;
  const t0 = Date.now();
  const skip = JSON.parse((await db.get("SELECT value FROM settings WHERE key = 'r2:skip'"))?.value || '[]');
  const ignore = (id) =>
    db.run(
      "INSERT INTO settings (key, value) VALUES ('r2:skip', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify([...skip, id].slice(-200)),
    ).then(() => skip.push(id));
  let moved = 0;
  let stop = null;
  while (!stop && Date.now() - t0 < budgetMs) {
    const v = await db.get(
      `SELECT id, mime, size, chunks, upload_id FROM videos WHERE ${IN_DB} AND complete = 1
         AND id NOT IN (SELECT value FROM json_each(?))
       ORDER BY (upload_id IS NULL), created_at LIMIT 1`,
      JSON.stringify(skip),
    );
    if (!v) break;
    const key = r2Key(v.id, v.mime);
    let uploadId = v.upload_id;
    if (!uploadId) {
      if (!(await r2Room(ctx, v.size))) {
        stop = 'full';
        break;
      }
      uploadId = await r2.createUpload(key, contentType(v.mime));
      countR2(ctx, 1);
      const { changes } = await db.run("UPDATE videos SET upload_id = ? WHERE id = ? AND upload_id IS NULL AND storage = 'db'", uploadId, v.id);
      if (!changes) {
        await trashR2(ctx, key, uploadId); // déjà pris en charge par un autre appel
        continue;
      }
    }
    const n = Math.ceil(v.size / r2.PART);
    const want = (p) => (p < n ? r2.PART : v.size - (n - 1) * r2.PART);
    let parts;
    try {
      parts = await r2.listParts(key, uploadId);
      countR2(ctx, 1);
    } catch (err) {
      if (err.status !== 404) throw err;
      // Envoi perdu (abandonné par R2) : il repart de zéro au prochain tour
      await db.run('UPDATE videos SET upload_id = NULL WHERE id = ? AND upload_id = ?', v.id, uploadId);
      continue;
    }
    const have = new Map(parts.filter((p) => p.n <= n && p.size === want(p.n)).map((p) => [p.n, p]));
    const per = r2.PART / CHUNK;
    let broken = false;
    for (let p = 1; p <= n && !broken; p++) {
      if (have.has(p)) continue;
      if (Date.now() - t0 > budgetMs) {
        stop = 'time';
        break;
      }
      const rows = await db.all('SELECT idx, data FROM video_chunks WHERE video_id = ? AND idx >= ? AND idx < ? ORDER BY idx', v.id, (p - 1) * per, p * per);
      const data = Buffer.concat(rows.map((r) => Buffer.from(r.data)));
      if (data.length !== want(p) || rows.some((r, i) => r.idx !== (p - 1) * per + i)) {
        broken = true; // vidéo incomplète dans la base : laissée là où elle est
        break;
      }
      await r2.putPart(key, uploadId, p, data);
      countR2(ctx, 1);
    }
    if (broken) {
      await db.run('UPDATE videos SET upload_id = NULL WHERE id = ? AND upload_id = ?', v.id, uploadId);
      await trashR2(ctx, key, uploadId);
      await ignore(v.id);
      continue;
    }
    if (stop) break;
    const done = await r2.listParts(key, uploadId);
    if (done.filter((p) => p.n <= n && p.size === want(p.n)).length !== n) continue; // une partie a manqué : nouveau tour
    await r2.completeUpload(key, uploadId, done.filter((p) => p.n <= n));
    const size = await r2.headObject(key);
    countR2(ctx, 2, 1);
    if (size !== v.size) {
      await db.run('UPDATE videos SET upload_id = NULL WHERE id = ? AND upload_id = ?', v.id, uploadId);
      await trashR2(ctx, key);
      await ignore(v.id);
      continue;
    }
    // Bascule : lue désormais depuis R2 ; ses morceaux quittent la base
    const { changes } = await db.run("UPDATE videos SET storage = 'r2', upload_id = NULL WHERE id = ? AND upload_id = ?", v.id, uploadId);
    if (!changes) {
      await trashR2(ctx, key); // vidéo effacée pendant le déplacement
      continue;
    }
    await db.run('DELETE FROM video_chunks WHERE video_id = ?', v.id);
    if (ctx.videoCache) for (let i = 0; i < Math.ceil(v.size / CHUNK); i++) ctx.videoCache.delete(`${v.id}:${i}`);
    moved++;
  }
  const left = await db.get(
    `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM videos WHERE ${IN_DB} AND complete = 1 AND id NOT IN (SELECT value FROM json_each(?))`,
    JSON.stringify(skip),
  );
  return { moved, left: left.n, leftBytes: left.bytes, skipped: skip.length, full: stop === 'full' };
}

// Ménage : envois ouverts sans aucun morceau (30 min), envois abandonnés (6 h) et vidéos jamais
// publiées ni envoyées en message (24 h)
async function cleanup(ctx) {
  const now = Date.now();
  const stale = await ctx.db.all(
    `SELECT id, poster FROM videos
     WHERE (complete = 0 AND created_at < ?)
        OR (complete = 0 AND storage = 'db' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM video_chunks c WHERE c.video_id = videos.id))
        OR (complete = 1 AND created_at < ? AND ${unused('videos')})
     LIMIT 50`,
    now - 6 * 3600 * 1000, now - 30 * 60 * 1000, now - 24 * 3600 * 1000,
  );
  for (const v of stale) await removeVideo(ctx, v.id);
  // Photos envoyées pour une publication jamais publiée (owner_id n'est effacé qu'à la publication)
  await ctx.db.run('DELETE FROM media WHERE owner_id IS NOT NULL AND created_at < ?', now - 24 * 3600 * 1000);
  await flushTrash(ctx).catch(() => {}); // fichiers R2 à effacer
}

async function removeVideo(ctx, id) {
  if (!id) return;
  const row = await ctx.db.get('SELECT poster, chunks, size, mime, storage, upload_id FROM videos WHERE id = ?', id);
  const n = Math.max(row?.chunks || 0, Math.ceil((row?.size || 0) / CHUNK), Math.ceil(maxBytes(ctx) / CHUNK));
  if (ctx.videoCache) for (let i = 0; i < n; i++) ctx.videoCache.delete(`${id}:${i}`);
  // Fichier R2 (ou envoi R2 en cours) : effacé par la corbeille, même si R2 ne répond pas maintenant
  if (row && (row.storage === 'r2' || row.upload_id)) {
    await trashR2(ctx, r2Key(id, row.mime));
    if (row.upload_id) await trashR2(ctx, r2Key(id, row.mime), row.upload_id);
  }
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

// Vidéos publiques (publications, stories), sous /media/v et /media/r. Une vidéo envoyée en message
// privé n'est jamais servie ici : elle passe par /media/dm, réservé aux personnes de la conversation.
// Vidéo rangée dans R2 : la lecture est renvoyée vers R2 (adresse signée) ; ses morceaux de 1 Mo
// sont lus directement dans R2 par le téléphone (sw.js), ou ici s'il ne peut pas.
function videoHandler(ctx) {
  // Morceaux les plus regardés gardés en mémoire : démarrage plus rapide des vidéos
  const { MediaCache } = require('./uploads');
  const cache = new MediaCache(64 * 1024 * 1024);
  ctx.videoCache = cache;

  async function sendChunk(id, idx, req, res, next) {
    const v = await ctx.db.get(
      `SELECT v.id, v.mime, v.storage, v.chunks, v.size, p.created_at AS posted_at, s.expires_at AS story_expires,
              ${IN_MESSAGE('v')} AS dm
       FROM videos v LEFT JOIN posts p ON p.video_id = v.id LEFT JOIN stories s ON s.video_id = v.id
       WHERE v.id = ? AND v.complete = 1`,
      id,
    );
    const r2 = v?.storage === 'r2';
    if (!v || v.dm || idx >= (r2 ? Math.ceil(v.size / CHUNK) : v.chunks) || (r2 && !ctx.r2)) return next();
    // Fin de vie : durée de vie de la publication (gardée : 30 jours de cache, renouvelés), fin de la
    // story ; vidéo pas encore publiée : 1 h
    const end = v.posted_at ? expiresAt(ctx, v.posted_at) ?? Date.now() + 30 * 86400 * 1000 : v.story_expires || Date.now() + 3600 * 1000;
    if (end <= Date.now()) return next();
    const key = `${id}:${idx}`;
    let data = cache.get(key)?.data;
    if (!data && r2) {
      try {
        data = await r2Chunk(ctx, v, idx);
      } catch {
        return res.status(503).end(); // R2 injoignable : le téléphone réessaie
      }
      cache.set(key, { data });
    } else if (!data) {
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
    const m = /^\/([a-f0-9]{32})\.(mp4|webm|json)$/.exec(req.path);
    if (!m) return next();
    const v = await ctx.db.get(
      `SELECT v.id, v.mime, v.size, v.storage, p.created_at AS posted_at, s.expires_at AS story_expires, ${IN_MESSAGE('v')} AS dm
       FROM videos v LEFT JOIN posts p ON p.video_id = v.id LEFT JOIN stories s ON s.video_id = v.id WHERE v.id = ? AND v.complete = 1`,
      m[1],
    );
    // Vidéo expirée (publication ou story) : plus jamais diffusée, même avant le ménage
    const lifeEnd = v?.posted_at ? expiresAt(ctx, v.posted_at) : v?.story_expires || null;
    if (!v || v.dm || (lifeEnd && lifeEnd <= Date.now())) return next();
    if (v.storage === 'r2') {
      if (!ctx.r2) return next();
      // Adresse R2 signée, la même pour tous pendant sa fenêtre : gardée une heure au plus (moins
      // si la vidéo s'efface avant) par le navigateur et le réseau de Vercel
      const { url, exp } = publicR2Url(ctx, v);
      const keep = Math.max(0, Math.min(3600, Math.floor(((lifeEnd || Infinity) - Date.now()) / 1000)));
      res.setHeader('Cache-Control', `public, max-age=${keep}`);
      res.setHeader('CDN-Cache-Control', `public, max-age=${keep}`);
      res.setHeader('Vercel-CDN-Cache-Control', `public, max-age=${keep}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // Pour sw.js : où lire les morceaux, et jusqu'à quand
      if (m[2] === 'json') return res.json({ url, exp, size: v.size, type: contentType(v.mime) });
      return res.redirect(302, url);
    }
    if (m[2] === 'json') return next();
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
    const v = await ctx.db.get('SELECT id, mime, size, poster, storage FROM videos WHERE id = ? AND complete = 1', m[1]);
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
    if (v.storage === 'r2') {
      if (!ctx.r2) return next();
      // Adresse R2 propre à cette demande, valable 2 h : gardée 10 min par ce navigateur seulement
      res.setHeader('Cache-Control', 'private, max-age=600');
      return res.redirect(302, ctx.r2.presignGet(r2Key(v.id, v.mime), { ttl: 2 * 3600 }).url);
    }
    res.setHeader('Content-Type', v.mime === 'video/webm' ? 'video/webm' : 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    return sendRange(ctx, ctx.videoCache, req, res, v.id, v.size);
  };
}

module.exports = {
  purgeExpired, expiresAt, CHUNK, maxBytes, PER_DAY, MAX_OPEN, PENDING_VIDEOS, unused, TYPES, newId, videoUrl, idFromUrl, looksLikeVideo,
  storageUsed, cleanup, removeVideo, videoHandler, dmVideoHandler, dmVideoUrl, dmPosterUrl,
  contentType, r2Key, r2Used, r2Ops, r2Room, countR2, trashR2, flushTrash, moveToR2, IN_DB, IN_R2,
};

'use strict';
// Ce que les messages privés et les groupes partagent : aperçus des publications partagées, vidéos
// envoyées en message (adresses réservées /media/dm), réactions possibles, texte des messages masqués.
const { getPost } = require('./social');
const V = require('./videos');

const HIDDEN = 'Message masqué : contenu potentiellement offensant';
// Réactions possibles à un message (une par personne)
const REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍', '🔥', '🙏'];
const placeholders = (list) => list.map(() => '?').join(',');

// Aperçus des vidéos partagées dans une liste de messages
async function postPreviews(ctx, rows, viewer) {
  const ids = [...new Set(rows.map((m) => m.post_id).filter(Boolean))];
  const map = new Map();
  for (const id of ids) {
    const p = await getPost(ctx, id, viewer, { admin: false });
    map.set(id, p ? { id: p.id, kind: p.kind, image: p.video?.poster || p.images[0] || null, body: p.body.slice(0, 80), author: { username: p.author.username, displayName: p.author.displayName, avatar: p.author.avatar } } : { id, unavailable: true });
  }
  return map;
}

// Vidéos envoyées en message : adresses réservées aux personnes de la conversation (/media/dm)
async function videoInfos(ctx, rows) {
  const ids = [...new Set(rows.map((m) => m.video_id).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const list = await ctx.db.all(`SELECT id, mime, width, height, duration, size, poster FROM videos WHERE complete = 1 AND id IN (${placeholders(ids)})`, ...ids);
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

module.exports = { HIDDEN, REACTIONS, placeholders, postPreviews, videoInfos };

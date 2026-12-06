'use strict';
// Récap de l'année : les chiffres (JSON) et l'image à partager (JPEG 1080 × 1920, format story).
// Réservé au compte lui-même, jamais mis en cache.
const express = require('express');
const { requireAuth } = require('../auth');
const { fail, intParam } = require('../http');
const R = require('../recap');

module.exports = function recapRoutes(ctx) {
  const r = express.Router();
  r.use('/recap', requireAuth);

  // ?year= : par défaut l'année du récap (en janvier, celle qui vient de finir) ; sinon une année
  // passée, ou celle qui commence (récap en cours)
  function yearOf(req) {
    if (req.query.year === undefined) return R.recapYear();
    const y = intParam(req.query.year);
    if (!y || y < R.FIRST_YEAR || y > R.parisYear()) fail(404, 'Ce récap n’existe pas.');
    if (y < R.parisYear(req.user.created_at)) fail(404, 'Tu n’étais pas encore sur AURUM cette année-là.');
    return y;
  }

  r.get('/recap', async (req, res) => {
    const recap = await R.buildRecap(ctx, req.user, yearOf(req));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ recap });
  });

  r.get('/recap/image', async (req, res) => {
    const recap = await R.buildRecap(ctx, req.user, yearOf(req));
    // Le moteur de dessin n'est chargé qu'ici
    const { renderRecap } = require('../cards');
    const { loadImage } = require('../share');
    // Compte préféré sur l'image seulement s'il est public (l'image est faite pour être partagée)
    const favorite = recap.viewer.creators.find((c) => !c.private) || null;
    const [avatar, favoriteAvatar] = await Promise.all([loadImage(ctx, recap.user.avatar), loadImage(ctx, favorite?.avatar)]);
    let host = '';
    try {
      host = new URL(ctx.config.baseUrl).host;
    } catch {
      /* adresse du site non réglée : pas de pied de page */
    }
    const buf = await renderRecap({ recap, avatar, favorite, favoriteAvatar, host });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `inline; filename="aurum-recap-${recap.year}.jpg"`);
    res.end(buf);
  });

  return r;
};

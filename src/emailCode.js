'use strict';
// Code de confirmation envoyé par courriel à l'inscription : il prouve que l'adresse appartient à
// la personne. Gratuit (Brevo, 300 courriels par jour ; ou un serveur SMTP), contrairement au SMS.
// Activé par EMAIL_VERIFICATION=1, seulement si un service d'envoi est configuré : sans lui,
// l'inscription reste possible sans code. Ni l'adresse ni le code ne sont gardés en clair.
const crypto = require('node:crypto');
const { fail } = require('./http');
const { hmac } = require('./phone');

const CODE_MS = 15 * 60e3;
const MAX_TRIES = 5;
const RESEND_MS = 60e3;
const PER_EMAIL_DAY = 5;
const PER_IP_DAY = 10;
const DAY = 86400e3;

const enabled = (ctx) => Boolean(ctx.config.emailVerification && ctx.mailer?.enabled);
const hashEmail = (ctx, email) => hmac(ctx, `mail:${String(email).toLowerCase()}`);

// Envoie un code à 6 chiffres : un par minute et 5 par jour pour une adresse, 10 par jour depuis
// une même connexion, et un plafond pour tout le site (EMAIL_CODE_DAILY_LIMIT)
async function sendCode(ctx, email, ip) {
  const { db, config } = ctx;
  const hash = await hashEmail(ctx, email);
  const from = await hmac(ctx, `ip:${ip}`);
  const now = Date.now();
  await db.run('DELETE FROM email_log WHERE created_at <= ?', now - DAY);
  await db.run('DELETE FROM email_codes WHERE expires_at <= ?', now);
  const { changes } = await db.run(
    `INSERT INTO email_log (email_hash, ip_hash, created_at) SELECT ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM email_log WHERE email_hash = ? AND created_at > ?)
       AND (SELECT COUNT(*) FROM email_log WHERE email_hash = ?) < ?
       AND (SELECT COUNT(*) FROM email_log WHERE ip_hash = ?) < ?
       AND (SELECT COUNT(*) FROM email_log) < ?`,
    hash, from, now, hash, now - RESEND_MS, hash, PER_EMAIL_DAY, from, PER_IP_DAY, config.emailCodeDailyLimit,
  );
  if (!changes) {
    // Code demandé il y a moins d'une minute pour cette adresse : celui-là est toujours valable
    if (await db.get('SELECT 1 AS x FROM email_codes WHERE email_hash = ? AND expires_at > ?', hash, now + CODE_MS - RESEND_MS)) return;
    fail(429, 'Trop de codes demandés. Attends un peu avant de réessayer.', 'MAIL_LIMIT');
  }
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await db.run(
    `INSERT INTO email_codes (email_hash, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
     ON CONFLICT(email_hash) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
    hash, await hmac(ctx, `code:${hash}:${code}`), now + CODE_MS,
  );
  const { codeEmail } = require('./emails');
  try {
    await ctx.mailer.send({ to: email, ...codeEmail(config, code) });
  } catch (err) {
    console.error('[courriel] code non envoyé :', err.message);
    await db.run('DELETE FROM email_codes WHERE email_hash = ?', hash);
    fail(502, 'Le courriel n’a pas pu être envoyé. Vérifie l’adresse puis réessaie dans un instant.', 'MAIL_FAILED');
  }
}

// Code saisi : 5 essais au plus par code envoyé
async function checkCode(ctx, email, input) {
  const code = String(input || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) fail(400, 'Entre le code à 6 chiffres reçu par e-mail.', 'MAIL_CODE');
  const hash = await hashEmail(ctx, email);
  const row = await ctx.db.get(
    'UPDATE email_codes SET attempts = attempts + 1 WHERE email_hash = ? AND expires_at > ? AND attempts < ? RETURNING code_hash',
    hash, Date.now(), MAX_TRIES,
  );
  if (!row) fail(400, 'Ce code n’est plus valable. Demande-en un nouveau.', 'MAIL_CODE');
  const expected = Buffer.from(row.code_hash, 'hex');
  const given = Buffer.from(await hmac(ctx, `code:${hash}:${code}`), 'hex');
  if (!crypto.timingSafeEqual(expected, given)) fail(400, 'Code incorrect.', 'MAIL_CODE');
}

const dropCode = async (ctx, email) => ctx.db.run('DELETE FROM email_codes WHERE email_hash = ?', await hashEmail(ctx, email));

module.exports = { enabled, sendCode, checkCode, dropCode };

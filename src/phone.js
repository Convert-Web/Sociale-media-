'use strict';
// Numéro de téléphone à l'inscription : un seul compte par numéro.
// Le numéro n'est jamais gardé en clair, seulement son empreinte (HMAC) : elle suffit pour savoir
// qu'il est déjà pris, et personne ne peut le relire dans la base. La clé de l'empreinte est tirée au
// hasard et rangée dans la base, ou fournie par PHONE_SECRET (à régler dès le départ et à ne plus
// changer : avec une autre clé, les numéros déjà pris ne seraient plus reconnus).
// Vérification par SMS (facultative, SMS_VERIFICATION=1) : sans elle, rien ne prouve que le numéro
// saisi appartient à la personne.
const crypto = require('node:crypto');
const { fail } = require('./http');

const INVALID = 'Entre un numéro de mobile français (06 ou 07), ou un numéro étranger commençant par « + » et l’indicatif du pays.';

// Indicatifs français : métropole et outre-mer
const FRENCH = ['33', '262', '590', '594', '596'];
// Mobiles d'outre-mer écrits comme en métropole (0690…) : le même numéro qu'avec +590
const OVERSEAS = [[/^69[01]/, '590'], [/^694/, '594'], [/^69[67]/, '596'], [/^(69[23]|639)/, '262']];
// Pays où l'on ajoute un « 0 » devant le numéro national : retiré après l'indicatif (+32 0470 = +32 470)
const TRUNK_ZERO = [...FRENCH, '32', '41', '44', '49', '212', '213'];

// « 06 12 34 56 78 », « +33 (0)6… », « 0033 6… » → « +33612345678 » (null : numéro refusé)
function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  // Un numéro copié depuis les contacts porte souvent des caractères invisibles ou des tirets
  // typographiques ; « (+33) 6… » s'écrit aussi
  const s = input.replace(/\p{Cf}/gu, '').replace(/[\p{Pd}\u2212]/gu, '-').trim().replace(/^\(\s*(\+|00)\s*(\d{1,3})\s*\)/, '$1$2 ');
  if (s.length > 30 || !/^[+(]?[\d\s().\/-]+$/.test(s)) return null;
  const plain = s.replace(/\D/g, '');
  let intl;
  if (s.startsWith('+') || plain.startsWith('00')) {
    const digits = s.replace(/\(0\)/g, '').replace(/\D/g, '');
    intl = s.startsWith('+') ? digits : digits.slice(2);
  } else if (/^0\d{9}$/.test(plain)) intl = `33${plain.slice(1)}`;
  else return null;
  const trunk = TRUNK_ZERO.find((c) => intl.startsWith(c));
  if (trunk && intl[trunk.length] === '0') intl = trunk + intl.slice(trunk.length + 1);
  const french = FRENCH.find((c) => intl.startsWith(c));
  if (french) {
    const national = intl.slice(french.length);
    if (!/^[67]\d{8}$/.test(national)) return null; // mobiles seulement
    const overseas = french === '33' && OVERSEAS.find(([re]) => re.test(national));
    return `+${overseas ? overseas[1] : french}${national}`;
  }
  return /^[1-9]\d{7,14}$/.test(intl) ? `+${intl}` : null;
}

async function secret(ctx) {
  if (ctx.config.phone?.secret) return ctx.config.phone.secret;
  if (!ctx.phoneKey) {
    // Deux démarrages simultanés : la première clé enregistrée l'emporte
    await ctx.db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('vibz:phone-key', ?)", crypto.randomBytes(32).toString('hex'));
    ctx.phoneKey = (await ctx.db.get("SELECT value FROM settings WHERE key = 'vibz:phone-key'")).value;
  }
  return ctx.phoneKey;
}
const hmac = async (ctx, value) => crypto.createHmac('sha256', await secret(ctx)).update(value).digest('hex');
const hashPhone = (ctx, phone) => hmac(ctx, `tel:${phone}`);

// ── Vérification par SMS ─────────────────────────────────────────────────────────────────────
const CODE_MS = 10 * 60e3;
const MAX_TRIES = 5;
const RESEND_MS = 60e3;
const PER_PHONE_DAY = 5;
const PER_IP_DAY = 10;
const DAY = 86400e3;

// Envoi par Brevo (SMS transactionnels, payants : des crédits SMS sont nécessaires)
function createSmsSender(config) {
  const key = config.mail?.brevoKey;
  if (!config.phone?.verify) return null;
  if (!key) {
    console.warn('[sms] SMS_VERIFICATION est activée sans BREVO_API_KEY : aucune inscription ne sera possible.');
    return null;
  }
  return async ({ to, text }) => {
    const res = await fetch('https://api.brevo.com/v3/transactionalSMS/send', {
      method: 'POST',
      headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
      // « unicodeEnabled » seulement si nécessaire : un SMS en Unicode est limité à 70 caractères et
      // le code serait facturé deux SMS
      body: JSON.stringify({ sender: config.phone.sender, recipient: to.replace(/^\+/, ''), content: text, type: 'transactional', unicodeEnabled: !/^[\x20-\x7e]*$/.test(text) }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      throw new Error(`Brevo a refusé le SMS (${res.status}) : ${detail.message || detail.code || 'erreur inconnue'}`);
    }
  };
}

// Envoie un code à 6 chiffres. Chaque SMS coûte de l'argent : limites par numéro, par adresse et
// pour tout le site, et seulement vers les pays prévus (SMS_COUNTRIES).
async function sendCode(ctx, phone, ip) {
  const { db, config } = ctx;
  if (!config.phone.countries.some((c) => phone.startsWith(`+${c}`))) fail(400, 'L’inscription par SMS n’est pas encore proposée pour ce pays.', 'PHONE_COUNTRY');
  if (!ctx.smsSender) fail(503, 'L’envoi de SMS n’est pas disponible pour le moment.', 'SMS_UNAVAILABLE');
  const hash = await hashPhone(ctx, phone);
  const from = await hmac(ctx, `ip:${ip}`);
  const now = Date.now();
  await db.run('DELETE FROM sms_log WHERE created_at <= ?', now - DAY);
  await db.run('DELETE FROM phone_codes WHERE expires_at <= ?', now);
  // Limites vérifiées dans la même requête que l'enregistrement (demandes simultanées comprises)
  const { changes } = await db.run(
    `INSERT INTO sms_log (phone_hash, ip_hash, created_at) SELECT ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM sms_log WHERE phone_hash = ? AND created_at > ?)
       AND (SELECT COUNT(*) FROM sms_log WHERE phone_hash = ?) < ?
       AND (SELECT COUNT(*) FROM sms_log WHERE ip_hash = ?) < ?
       AND (SELECT COUNT(*) FROM sms_log) < ?`,
    hash, from, now, hash, now - RESEND_MS, hash, PER_PHONE_DAY, from, PER_IP_DAY, config.phone.dailyLimit,
  );
  if (!changes) fail(429, 'Trop de codes demandés. Attends un peu avant de réessayer.', 'SMS_LIMIT');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await db.run(
    `INSERT INTO phone_codes (phone_hash, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
     ON CONFLICT(phone_hash) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
    hash, await hmac(ctx, `code:${hash}:${code}`), now + CODE_MS,
  );
  try {
    await ctx.smsSender({ to: phone, text: `${config.appName} : ton code est ${code}. Valable 10 minutes. Ne le partage avec personne.` });
  } catch (err) {
    console.error('[sms] échec :', err.message);
    fail(502, 'Le SMS n’a pas pu être envoyé. Vérifie le numéro puis réessaie dans un instant.', 'SMS_FAILED');
  }
}

// Code saisi : 5 essais au plus par code envoyé
async function checkCode(ctx, phone, input) {
  const code = String(input || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) fail(400, 'Entre le code à 6 chiffres reçu par SMS.', 'SMS_CODE');
  const hash = await hashPhone(ctx, phone);
  const row = await ctx.db.get(
    'UPDATE phone_codes SET attempts = attempts + 1 WHERE phone_hash = ? AND expires_at > ? AND attempts < ? RETURNING code_hash',
    hash, Date.now(), MAX_TRIES,
  );
  if (!row) fail(400, 'Ce code n’est plus valable. Demande-en un nouveau.', 'SMS_CODE');
  const expected = Buffer.from(row.code_hash, 'hex');
  const given = Buffer.from(await hmac(ctx, `code:${hash}:${code}`), 'hex');
  if (!crypto.timingSafeEqual(expected, given)) fail(400, 'Code incorrect.', 'SMS_CODE');
}

const dropCode = async (ctx, hash) => ctx.db.run('DELETE FROM phone_codes WHERE phone_hash = ?', hash);

module.exports = { INVALID, normalizePhone, hashPhone, createSmsSender, sendCode, checkCode, dropCode, hmac };

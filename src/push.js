'use strict';
// Notifications push (Web Push) : messages, abonnements, commentaires, LIVE.
// Les clés VAPID sont générées une seule fois puis conservées dans la base :
// aucune configuration n'est nécessaire chez l'hébergeur.
const webpush = require('web-push');
const { publicEndpoint, pushAgent } = require('./netguard');

let cached = null;

async function vapidKeys(ctx) {
  if (cached) return cached;
  let row = await ctx.db.get("SELECT value FROM settings WHERE key = 'vapid'");
  if (!row) {
    const keys = webpush.generateVAPIDKeys();
    // Si deux instances démarrent en même temps, la première clé enregistrée l'emporte.
    await ctx.db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('vapid', ?)", JSON.stringify(keys));
    row = await ctx.db.get("SELECT value FROM settings WHERE key = 'vapid'");
  }
  cached = JSON.parse(row.value);
  return cached;
}

function subject(config) {
  return config.baseUrl.startsWith('https://') ? config.baseUrl : 'mailto:notifications@vibz.invalid';
}

// Envoie une notification à tous les appareils d'un membre (sans jamais faire échouer la requête).
async function sendPush(ctx, userId, payload) {
  try {
    // Une adresse d'abonnement qui ne mène pas à un service public n'est jamais contactée
    const subs = (await ctx.db.all('SELECT * FROM push_subscriptions WHERE user_id = ?', userId)).filter((s) => publicEndpoint(s.endpoint));
    if (!subs.length) return 0;
    const { publicKey, privateKey } = await vapidKeys(ctx);
    const send = ctx.pushSender || webpush.sendNotification;
    const body = JSON.stringify(payload);
    let delivered = 0;
    const jobs = subs.map(async (s) => {
      try {
        await send(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          body,
          { vapidDetails: { subject: subject(ctx.config), publicKey, privateKey }, TTL: 24 * 3600, urgency: 'high', timeout: 4000, agent: pushAgent },
        );
        delivered++;
      } catch (err) {
        // Abonnement expiré ou révoqué : on l'oublie.
        if (err.statusCode === 404 || err.statusCode === 410) {
          await ctx.db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id);
        } else {
          console.warn('[push] envoi impossible :', err.statusCode || '', err.message);
        }
      }
    });
    // On n'attend jamais plus de 5 secondes (hébergement serverless).
    await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, 5000))]);
    return delivered;
  } catch (err) {
    console.warn('[push] erreur :', err.message);
    return 0;
  }
}

// Une même notification pour tous les membres qui l'acceptent (Sujet du jour) : envois en parallèle
// (20 à la fois), 8 secondes au plus (hébergement serverless). Les abonnements expirés sont oubliés.
async function sendPushToAll(ctx, payload, { pref = null, budget = 8000 } = {}) {
  try {
    const { prefs } = require('./social');
    const rows = await ctx.db.all(
      'SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth, u.notify_prefs FROM push_subscriptions ps JOIN users u ON u.id = ps.user_id WHERE u.banned_at IS NULL',
    );
    const subs = rows.filter((r) => publicEndpoint(r.endpoint) && (!pref || prefs(r)[pref] !== false));
    if (!subs.length) return 0;
    const { publicKey, privateKey } = await vapidKeys(ctx);
    const send = ctx.pushSender || webpush.sendNotification;
    const body = JSON.stringify(payload);
    const end = Date.now() + budget;
    let next = 0;
    let delivered = 0;
    const worker = async () => {
      while (next < subs.length && Date.now() < end) {
        const s = subs[next++];
        try {
          await send(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            body,
            { vapidDetails: { subject: subject(ctx.config), publicKey, privateKey }, TTL: 6 * 3600, urgency: 'normal', timeout: 4000, agent: pushAgent },
          );
          delivered++;
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) await ctx.db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id).catch(() => {});
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(20, subs.length) }, worker));
    if (next < subs.length) console.warn(`[push] envoi groupé interrompu : ${subs.length - next} appareils non prévenus`);
    return delivered;
  } catch (err) {
    console.warn('[push] envoi groupé :', err.message);
    return 0;
  }
}

// Une notification par membre (groupes) : texte propre à chacun (payloadFor, qui peut renvoyer null
// pour ne rien envoyer), seulement pour les membres qui ont au moins un appareil abonné. Douze à la
// fois, budget de temps limité (hébergement serverless). Les abonnements expirés sont oubliés.
async function sendPushMany(ctx, userIds, payloadFor, { budget = 6000 } = {}) {
  try {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return 0;
    const byUser = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const rows = await ctx.db.all(`SELECT * FROM push_subscriptions WHERE user_id IN (${part.map(() => '?').join(',')})`, ...part);
      for (const s of rows) {
        if (!publicEndpoint(s.endpoint)) continue;
        if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
        byUser.get(s.user_id).push(s);
      }
    }
    if (!byUser.size) return 0;
    const { publicKey, privateKey } = await vapidKeys(ctx);
    const send = ctx.pushSender || webpush.sendNotification;
    const end = Date.now() + budget;
    const queue = [...byUser.keys()];
    let delivered = 0;
    const worker = async () => {
      while (queue.length && Date.now() < end) {
        const userId = queue.shift();
        const payload = await payloadFor(userId);
        if (!payload) continue;
        const body = JSON.stringify(payload);
        for (const s of byUser.get(userId)) {
          try {
            await send(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
              body,
              { vapidDetails: { subject: subject(ctx.config), publicKey, privateKey }, TTL: 24 * 3600, urgency: 'high', timeout: 4000, agent: pushAgent },
            );
            delivered++;
          } catch (err) {
            if (err.statusCode === 404 || err.statusCode === 410) await ctx.db.run('DELETE FROM push_subscriptions WHERE id = ?', s.id).catch(() => {});
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(12, queue.length) }, worker));
    if (queue.length) console.warn(`[push] groupe : ${queue.length} membres non prévenus (temps écoulé)`);
    return delivered;
  } catch (err) {
    console.warn('[push] envoi au groupe :', err.message);
    return 0;
  }
}

module.exports = { vapidKeys, sendPush, sendPushToAll, sendPushMany };

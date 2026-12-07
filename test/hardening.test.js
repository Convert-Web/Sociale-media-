'use strict';
// Sécurité renforcée : en-têtes identiques sur Vercel et sur le serveur, écritures venues d'un autre
// site refusées, notifications jamais envoyées vers une adresse interne, clé de la tâche planifiée.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, signup } = require('./helpers');
const { securityHeaders } = require('../src/application');
const { privateIp, publicEndpoint, safeLookup } = require('../src/netguard');
const { sendPush } = require('../src/push');

let srv;
let pushes = [];
test.before(async () => {
  srv = await startServer({ cronSecret: 'cle-cron' }, { pushSender: async (sub) => pushes.push(sub.endpoint) });
});
test.after(() => srv.close());

test('en-têtes de sécurité : vercel.json et le serveur envoient exactement les mêmes', () => {
  const sent = {};
  securityHeaders({ cookieSecure: true })(null, { setHeader: (k, v) => (sent[k] = v) }, () => {});
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  const global = vercel.headers.find((h) => h.source === '/(.*)');
  assert.deepEqual(Object.fromEntries(global.headers.map((x) => [x.key, x.value])), sent);
  assert.equal(sent['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(sent['X-Permitted-Cross-Domain-Policies'], 'none');
});

test('pages isolées des autres fenêtres, réponses de l’API réservées à AURUM', async () => {
  const page = await fetch(`${srv.base}/rejoindre`);
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('origin-agent-cluster'), '?1');
  const api = await fetch(`${srv.base}/api/session`);
  assert.equal(api.headers.get('cross-origin-resource-policy'), 'same-origin');
});

test('écriture lancée depuis un autre site : refusée, même avec l’en-tête de l’application', async () => {
  const c = await signup(srv.base, 'garde1');
  const send = (site, url = '/api/auth/logout', withHeader = true) =>
    fetch(srv.base + url, { method: 'POST', headers: { ...(withHeader ? { 'x-vibz': '1' } : {}), cookie: c.cookie, ...(site ? { 'sec-fetch-site': site } : {}) } });
  assert.equal((await send('cross-site')).status, 403);
  assert.equal((await send('same-site')).status, 403);
  // Départ d'un LIVE envoyé à la fermeture de l'onglet (sans en-tête) : refusé s'il vient d'ailleurs
  assert.equal((await send('cross-site', '/api/live/1/leave', false)).status, 403);
  assert.notEqual((await send('same-origin', '/api/live/1/leave', false)).status, 403);
  // Depuis AURUM (ou un client sans cet en-tête) : accepté
  assert.equal((await send('same-origin')).status, 200);
});

test('garde réseau : adresses internes refusées, services de notifications acceptés', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '169.254.169.254', '192.168.1.1', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '0.0.0.0', 'pas-une-ip']) assert.equal(privateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '142.250.74.100', '2a00:1450:4007:80e::200a']) assert.equal(privateIp(ip), false, ip);
  for (const u of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QWE', 'https://updates.push.services.mozilla.com/wpush/v2/x']) assert.equal(publicEndpoint(u), true, u);
  for (const u of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://machine.local/x', 'https://a.internal/x', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'pas une adresse']) {
    assert.equal(publicEndpoint(u), false, u);
  }
  // Un nom qui mène à la machine elle-même est bloqué au moment de la connexion
  for (const opts of [{}, { all: true }, 4]) {
    const err = await new Promise((resolve) => safeLookup('localhost', opts, (e) => resolve(e)));
    assert.equal(err?.code, 'EADDRBLOCKED', JSON.stringify(opts));
  }
});

test('notification : une adresse d’abonnement interne enregistrée n’est jamais contactée', async () => {
  const c = await signup(srv.base, 'garde2');
  for (const endpoint of ['https://127.0.0.1/piege', 'https://push.exemple/vrai-appareil']) {
    await srv.ctx.db.run('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)', c.user.id, endpoint, 'k'.repeat(40), 'a'.repeat(16), Date.now());
  }
  pushes = [];
  const delivered = await sendPush(srv.ctx, c.user.id, { title: 'AURUM', body: 'Essai', url: '/' });
  assert.equal(delivered, 1);
  assert.deepEqual(pushes, ['https://push.exemple/vrai-appareil']);
  // Et l'enregistrement d'une telle adresse est refusé
  const res = await fetch(`${srv.base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'x-vibz': '1', cookie: c.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://10.0.0.1/abonnement', keys: { p256dh: 'k'.repeat(40), auth: 'a'.repeat(16) } }),
  });
  assert.equal(res.status, 400);
});

test('tâche planifiée : sans la bonne clé, refusée', async () => {
  assert.equal((await fetch(`${srv.base}/api/cron/subject`, { headers: { authorization: 'Bearer pas-la-bonne' } })).status, 401);
  assert.equal((await fetch(`${srv.base}/api/cron/subject`, { headers: { authorization: 'Bearer cle-cro' } })).status, 401);
  assert.equal((await fetch(`${srv.base}/api/cron/subject`)).status, 401);
});

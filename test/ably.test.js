'use strict';
// Temps réel par Ably (Vercel) : jetons, canaux, envois groupés, repli. Ably est simulé : aucun
// appel réseau réel.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, client, signup } = require('./helpers');
const { parseKey, signToken, createAbly } = require('../src/ably');

const KEY = 'appX.keyY:secretZ';

// Faux Ably : garde chaque requête groupée (et répond avec le statut voulu)
function fakeAbly() {
  const calls = [];
  const fake = {
    calls,
    status: 201,
    fetch: async (url, opts) => {
      calls.push({ url, headers: opts.headers, specs: JSON.parse(opts.body) });
      const body = fake.status < 300 ? '{}' : JSON.stringify({ error: { message: 'Clé refusée', code: 40101 } });
      return new Response(body, { status: fake.status, headers: { 'content-type': 'application/json' } });
    },
    // Évènements « name » publiés sur ce canal (données décodées)
    sent: (name, channel) =>
      calls
        .flatMap((c) => c.specs)
        .filter((s) => s.channels.includes(channel) && s.messages[0].name === name)
        .map((s) => JSON.parse(s.messages[0].data)),
  };
  return fake;
}

const channelsOf = (res) => new URL(res.data.url).searchParams.get('channels').split(',');

test('Ably : clé, jeton signé (écoute seule) et serveur classique sans Ably', () => {
  assert.equal(parseKey('pas-une-cle'), null);
  const key = parseKey(' appX.keyY:c2VjcmV0K/= ');
  assert.equal(key.name, 'appX.keyY');
  const now = Date.UTC(2026, 0, 1);
  const [h, p, sig] = signToken(key, ['u:7'], 3600, now).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { typ: 'JWT', alg: 'HS256', kid: 'appX.keyY' });
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.deepEqual(JSON.parse(claims['x-ably-capability']), { 'u:7': ['subscribe'] });
  assert.ok(claims.iat < now / 1000 && claims.exp > now / 1000 + 3500);
  assert.equal(sig, crypto.createHmac('sha256', 'c2VjcmV0K/=').update(`${h}.${p}`).digest('base64url'));
  // Connexion permanente (serveur classique) ou pas de clé : Ably n'est pas utilisé
  assert.equal(createAbly({ realtime: 'sse', ably: { key: KEY } }), null);
  assert.equal(createAbly({ realtime: 'poll', ably: { key: '' } }), null);
});

test('Ably : envois regroupés en une requête, 100 canaux au plus par envoi', async () => {
  const fake = fakeAbly();
  const ably = createAbly({ realtime: 'poll', ably: { key: KEY } }, { fetch: fake.fetch });
  for (let i = 1; i <= 150; i++) ably.publish(`u:${i}`, 'gmessage', { id: 1 });
  ably.publish('u:1', 'counters', { messages: 1 });
  assert.equal(ably.pending(), true);
  await ably.flush();
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].url, 'https://main.realtime.ably.net/messages');
  assert.equal(fake.calls[0].headers.authorization, `Basic ${Buffer.from(KEY).toString('base64')}`);
  const specs = fake.calls[0].specs;
  assert.deepEqual(specs.map((s) => s.channels.length), [100, 50, 1]);
  assert.deepEqual(specs[2], { channels: ['u:1'], messages: [{ name: 'counters', data: '{"messages":1}', encoding: 'json' }] });
  assert.equal(ably.pending(), false);
  assert.equal(ably.status().sent, 151);
});

test('Ably : jeton par compte, évènements publiés avant la fin de la réponse, aux seuls comptes présents', async () => {
  const fake = fakeAbly();
  const srv = await startServer({ realtime: 'poll', ably: { key: KEY } }, { ablyFetch: fake.fetch });
  try {
    const guest = client(srv.base);
    assert.equal((await guest.get('/api/session')).data.config.push, true);
    assert.equal((await guest.get('/api/realtime/token')).status, 401);
    const admin = await signup(srv.base, 'ably_admin'); // premier compte : administrateur
    const lea = await signup(srv.base, 'lea_ably');
    const max = await signup(srv.base, 'max_ably');

    const tok = await max.get('/api/realtime/token');
    assert.equal(tok.status, 200);
    assert.match(tok.headers.get('cache-control'), /no-store/);
    const url = new URL(tok.data.url);
    assert.equal(`${url.origin}${url.pathname}`, 'https://main.realtime.ably.net/sse');
    assert.deepEqual(channelsOf(tok), [`u:${max.user.id}`]);
    assert.equal(url.searchParams.get('heartbeats'), 'true');
    const claims = JSON.parse(Buffer.from(url.searchParams.get('accessToken').split('.')[1], 'base64url'));
    assert.deepEqual(JSON.parse(claims['x-ably-capability']), { [`u:${max.user.id}`]: ['subscribe'] });
    assert.ok(tok.data.expires > Date.now() + 50 * 60e3);

    // Léa n'a pas ouvert l'application : rien ne lui est publié ; Max (présent) reçoit son écho,
    // publié avant la réponse (rien ne s'exécute plus après elle sur Vercel)
    await max.post('/api/conversations/lea_ably', { body: 'Salut Léa' });
    assert.equal(fake.calls.flatMap((c) => c.specs).filter((s) => s.channels.includes(`u:${lea.user.id}`)).length, 0);
    assert.equal(fake.sent('message', `u:${max.user.id}`)[0].echo, true);

    // Léa ouvre l'application (relecture des compteurs) : le message suivant lui arrive aussitôt
    await lea.get('/api/counters');
    fake.calls.length = 0;
    await max.post('/api/conversations/lea_ably', { body: 'Tu es là ?' });
    const [msg] = fake.sent('message', `u:${lea.user.id}`);
    assert.equal(msg.message.body, 'Tu es là ?');
    assert.equal(msg.from.username, 'max_ably');
    const [counters] = fake.sent('counters', `u:${lea.user.id}`);
    assert.ok(counters.messages >= 1);
    // Une seule requête à Ably pour toute la réponse
    assert.equal(fake.calls.length, 1);
    // Administration : Ably actif, messages comptés
    const on = (await admin.get('/api/admin/overview')).data.ably;
    assert.equal(on.ready, true);
    assert.equal(on.lastError, null);
    assert.ok(on.sent >= 2);

    // Ably refuse les envois (clé révoquée) : plus de jeton, l'application revient à la relecture
    fake.status = 401;
    await max.post('/api/conversations/lea_ably', { body: 'Encore là ?' });
    const refused = await lea.get('/api/realtime/token');
    assert.equal(refused.status, 404);
    assert.equal(refused.data.code, 'NO_PUSH');
    assert.equal((await lea.get('/api/counters')).data.push, false);
    const off = (await admin.get('/api/admin/overview')).data.ably;
    assert.equal(off.ready, false);
    assert.equal(off.lastError.status, 401);
  } finally {
    await srv.close();
  }
});

test('Ably : LIVE — canaux du créateur et du spectateur, offre, réponse, fil, départ, fin', async () => {
  const fake = fakeAbly();
  const srv = await startServer({ realtime: 'poll', ably: { key: KEY } }, { ablyFetch: fake.fetch });
  try {
    await signup(srv.base, 'live_ably_admin');
    const star = await signup(srv.base, 'star_ably');
    const fan = await signup(srv.base, 'fan_ably');
    const live = (await star.post('/api/live', { title: 'Direct' })).data.live;
    const id = live.id;

    assert.deepEqual(channelsOf(await star.get(`/api/live/${id}/realtime`)), [`live:${id}`, `live:${id}:h`]);
    // Spectateur : seulement une fois arrivé, avec son propre canal (même sans compte)
    assert.equal((await fan.get(`/api/live/${id}/realtime?peer=0123456789abcdef`)).status, 409);
    const peer = (await fan.post(`/api/live/${id}/join`, {})).data.peer;
    assert.deepEqual(channelsOf(await fan.get(`/api/live/${id}/realtime?peer=${peer}`)), [`live:${id}`, `live:${id}:p:${peer}`]);
    const guest = client(srv.base);
    const guestPeer = (await guest.post(`/api/live/${id}/join`, {})).data.peer;
    assert.equal((await guest.get(`/api/live/${id}/realtime?peer=${guestPeer}`)).status, 200);

    // Offre → canal du créateur (avec son numéro, aussi donné par la relecture du créateur)
    const offer = await fan.post(`/api/live/${id}/offer`, { peer, sdp: 'v=0 offre' });
    assert.ok(offer.data.id);
    assert.deepEqual(fake.sent('offer', `live:${id}:h`), [{ id: offer.data.id, peer, sdp: 'v=0 offre' }]);
    assert.equal((await star.get(`/api/live/${id}/host`)).data.offers[0].id, offer.data.id);
    // Réponse → canal du spectateur, avec le numéro de l'offre à laquelle elle répond
    await star.post(`/api/live/${id}/answer`, { peer, offer: offer.data.id, sdp: 'v=0 réponse' });
    assert.deepEqual(fake.sent('answer', `live:${id}:p:${peer}`), [{ offer: offer.data.id, sdp: 'v=0 réponse' }]);

    // Commentaire → fil du direct, sous la même forme que la relecture
    await fan.post(`/api/live/${id}/comment`, { body: 'Trop bien' });
    const ev = fake.sent('event', `live:${id}`).find((e) => e.type === 'comment');
    assert.equal(ev.body, 'Trop bien');
    assert.equal(ev.user.username, 'fan_ably');
    const polled = await fan.get(`/api/live/${id}/poll?peer=${peer}&after=0`);
    assert.deepEqual(polled.data.events.find((e) => e.id === ev.id), ev);

    // Départ → le créateur ferme aussitôt la connexion de ce spectateur
    await fan.post(`/api/live/${id}/leave`, { peer });
    assert.deepEqual(fake.sent('gone', `live:${id}:h`), [{ peer }]);
    // Fin → évènement « end » sur le fil, plus de jeton
    await star.post(`/api/live/${id}/end`);
    assert.ok(fake.sent('event', `live:${id}`).some((e) => e.type === 'end'));
    assert.equal((await guest.get(`/api/live/${id}/realtime?peer=${guestPeer}`)).status, 410);
  } finally {
    await srv.close();
  }
});

test('Ably : sans clé, rien ne change (relecture régulière)', async () => {
  const srv = await startServer({ realtime: 'poll' });
  try {
    assert.equal(srv.ctx.ably, null);
    const c = await signup(srv.base, 'sans_ably');
    assert.equal((await c.get('/api/session')).data.config.push, undefined);
    const t = await c.get('/api/realtime/token');
    assert.equal(t.status, 404);
    assert.equal(t.data.code, 'NO_PUSH');
    assert.equal((await c.get('/api/counters')).data.push, undefined);
    assert.equal((await c.get('/api/admin/overview')).data.ably, null); // premier compte : administrateur
  } finally {
    await srv.close();
  }
});

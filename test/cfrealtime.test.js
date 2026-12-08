'use strict';
// LIVE avec Cloudflare Realtime : relais TURN, diffusion SFU, estimation de la consommation,
// plafond du mois et repli sur l'image directe du créateur.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup, client } = require('./helpers');
const { fakeRealtime } = require('./fake-cfrealtime');
const { createRealtime, cleanServers, BYTES_PER_SEC } = require('../src/cfrealtime');

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
const TRACKS = [
  { mid: '0', kind: 'video' },
  { mid: '1', kind: 'audio' },
];

test('Cloudflare Realtime : réglages incomplets et serveurs ICE nettoyés', async () => {
  assert.equal(createRealtime({ cfRealtime: {} }), null);
  assert.equal(createRealtime({ cfRealtime: { appId: 'a' } }), null); // secret absent
  const turnOnly = createRealtime({ cfRealtime: { turnKeyId: 'k', turnToken: 't' } });
  assert.equal(turnOnly.turn, true);
  assert.equal(turnOnly.sfu, false);
  assert.equal(turnOnly.sfuReady(), false);
  assert.deepEqual(
    cleanServers([{ urls: ['stun:a:3478', 'stun:a:53', 'http://x'] }, { urls: 'turn:b:3478?transport=udp', username: 'u', credential: 'c' }, { urls: [] }, null]),
    [{ urls: ['stun:a:3478'] }, { urls: ['turn:b:3478?transport=udp'], username: 'u', credential: 'c' }],
  );
});

test('sans Cloudflare : LIVE en image directe, comme avant', async () => {
  const s = await startServer();
  try {
    const host = await signup(s.base, 'direct_host');
    const start = await host.post('/api/live', { title: 'Sans Cloudflare' });
    assert.equal(start.status, 201);
    assert.equal(start.data.sfu, null);
    assert.deepEqual(start.data.iceServers, s.ctx.config.ice);
    const id = start.data.live.id;
    assert.equal((await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS })).status, 503);
    const join = await client(s.base).post(`/api/live/${id}/join`);
    assert.equal(join.data.sfu, null);
    assert.deepEqual(join.data.iceServers, s.ctx.config.ice);
    const overview = (await host.get('/api/admin/overview')).data; // premier compte : administrateur
    assert.equal(overview.live.realtime, null);
  } finally {
    await s.close();
  }
});

test('relais TURN : identifiants créés par le serveur, partagés quelques minutes, jamais sur les pages publiques', async () => {
  const cf = fakeRealtime();
  const s = await startServer({ cfRealtime: { turnKeyId: cf.config.turnKeyId, turnToken: cf.config.turnToken, maxBytes: cf.config.maxBytes } }, { cfFetch: cf.fetch });
  try {
    const host = await signup(s.base, 'turn_host');
    const start = await host.post('/api/live', { title: 'Relais' });
    assert.equal(start.data.sfu, null); // relais seul : pas de diffusion
    const servers = start.data.iceServers;
    const relay = servers.find((x) => x.username);
    assert.ok(relay, 'serveur relais donné au créateur');
    assert.ok(relay.urls.every((u) => !/:53(\?|$)/.test(u)));
    assert.ok(servers.flatMap((x) => x.urls).includes('turns:turn.cloudflare.com:443?transport=tcp'));
    const id = start.data.live.id;
    const guest = client(s.base);
    const join = await guest.post(`/api/live/${id}/join`);
    assert.deepEqual(join.data.iceServers, servers); // mêmes identifiants pendant 20 min
    assert.equal(cf.log.filter((l) => l.path.includes('/turn/')).length, 1);
    const sent = cf.log.find((l) => l.path.includes('/turn/'));
    assert.equal(sent.body.ttl, 6 * 3600);
    // Pages publiques du LIVE : jamais d'identifiants
    for (const url of [`/api/live/${id}`, '/api/live/user/turn_host']) {
      const r = await client(s.base).get(url);
      assert.ok(!JSON.stringify(r.data.iceServers).includes('credential'), url);
    }
    // Spectateur dont l'image passe par le relais : compté comme regardé par Cloudflare
    await guest.get(`/api/live/${id}/poll?peer=${join.data.peer}&relay=1`);
    assert.equal((await s.ctx.db.get('SELECT via FROM live_viewers WHERE peer = ?', join.data.peer)).via, 'relay');
    await s.ctx.db.run('UPDATE lives SET last_beat = ? WHERE id = ?', Date.now() - 10e3, id);
    await host.get(`/api/live/${id}/host`);
    const billed = (await s.ctx.db.get('SELECT billed_ms FROM lives WHERE id = ?', id)).billed_ms;
    assert.ok(billed >= 9e3 && billed <= 11e3, `temps compté : ${billed}`);
    // Plus de relais : de nouveau image directe
    await guest.get(`/api/live/${id}/poll?peer=${join.data.peer}&relay=0`);
    assert.equal((await s.ctx.db.get('SELECT via FROM live_viewers WHERE peer = ?', join.data.peer)).via, null);
  } finally {
    await s.close();
  }
  // Relais injoignable : STUN seul (le LIVE démarre quand même)
  const down = fakeRealtime();
  down.state.turnDown = true;
  const s2 = await startServer({ cfRealtime: { turnKeyId: down.config.turnKeyId, turnToken: down.config.turnToken, maxBytes: down.config.maxBytes } }, { cfFetch: down.fetch });
  try {
    const host = await signup(s2.base, 'turn_down');
    const start = await host.post('/api/live', { title: 'Relais en panne' });
    assert.equal(start.status, 201);
    assert.deepEqual(start.data.iceServers, s2.ctx.config.ice);
    assert.match((await host.get('/api/admin/overview')).data.live.realtime.turn.lastError, /502/);
  } finally {
    await s2.close();
  }
});

test('diffusion SFU : le créateur publie une fois, chaque spectateur reçoit par Cloudflare', async () => {
  const cf = fakeRealtime();
  const s = await startServer({ cfRealtime: cf.config, liveMaxViewers: 1 }, { cfFetch: cf.fetch });
  try {
    const host = await signup(s.base, 'sfu_host');
    const other = await signup(s.base, 'sfu_other');
    const start = await host.post('/api/live', { title: 'Diffusion' });
    assert.ok(start.data.sfu?.maxBitrate > 0);
    const id = start.data.live.id;

    // Entrées refusées
    assert.equal((await other.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS })).status, 403);
    for (const tracks of [[], [{ mid: '0', kind: 'video' }, { mid: '1', kind: 'video' }], [{ mid: 'a b', kind: 'video' }], [{ mid: '0', kind: 'screen' }]]) {
      assert.equal((await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks })).status, 400, JSON.stringify(tracks));
    }
    assert.equal((await host.post(`/api/live/${id}/sfu`, { sdp: '', tracks: TRACKS })).status, 400);

    // Publication : réponse de Cloudflare, proposée aux spectateurs une fois la liaison établie
    const pub = await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS });
    assert.equal(pub.status, 200);
    assert.match(pub.data.sdp, /fake-answer/);
    const hostSession = [...cf.sessions.entries()].find(([, v]) => v.tracks.get('video')?.location === 'local')[0];
    assert.equal(cf.sessions.get(hostSession).tracks.get('audio').mid, '1');
    const early = client(s.base);
    const j0 = await early.post(`/api/live/${id}/join`);
    assert.equal(j0.data.sfu, null); // liaison pas encore établie : image directe
    await host.get(`/api/live/${id}/host?sfu=1`);
    const p0 = await early.get(`/api/live/${id}/poll?peer=${j0.data.peer}`);
    assert.equal(p0.data.resync, 'sfu'); // se reconnecter pour passer par Cloudflare

    // Spectateurs par Cloudflare : plus nombreux que les places de l'image directe (1 ici)
    const viewers = [early, client(s.base), await signup(s.base, 'sfu_fan')];
    const joins = [];
    for (const v of viewers) {
      const j = await v.post(`/api/live/${id}/join`, v === early ? { peer: j0.data.peer } : {});
      assert.equal(j.status, 200, JSON.stringify(j.data));
      assert.match(j.data.sfu.sdp, /fake-offer/);
      joins.push(j.data);
    }
    const row = await s.ctx.db.get('SELECT via, sfu_session, sfu_from FROM live_viewers WHERE peer = ?', joins[1].peer);
    assert.equal(row.via, 'sfu');
    assert.equal(JSON.parse(row.sfu_from).s, hostSession);
    assert.deepEqual([...cf.sessions.get(row.sfu_session).tracks.values()].map((t) => t.from), [hostSession, hostSession]);
    // Réponse du téléphone : transmise à Cloudflare
    const ans = await viewers[1].post(`/api/live/${id}/sfu/answer`, { peer: joins[1].peer, sdp: 'v=0 réponse' });
    assert.equal(ans.status, 200);
    assert.deepEqual(cf.sessions.get(row.sfu_session).answers, ['v=0 réponse']);
    assert.equal((await viewers[1].post(`/api/live/${id}/sfu/answer`, { peer: 'ffffffffffffffff', sdp: 'v=0' })).status, 409);
    assert.equal((await viewers[1].post(`/api/live/${id}/sfu/answer`, { peer: joins[1].peer, sdp: '' })).status, 400);
    assert.equal((await viewers[1].get(`/api/live/${id}/poll?peer=${joins[1].peer}`)).data.resync, null);

    // Temps regardé par Cloudflare : 3 spectateurs pendant 10 s
    await s.ctx.db.run('UPDATE lives SET last_beat = ? WHERE id = ?', Date.now() - 10e3, id);
    const beat = await host.get(`/api/live/${id}/host?sfu=1`);
    assert.equal(beat.data.viewers, 3);
    const billed = (await s.ctx.db.get('SELECT billed_ms FROM lives WHERE id = ?', id)).billed_ms;
    assert.ok(billed >= 29e3 && billed <= 32e3, `temps compté : ${billed}`);
    const rt = (await host.get('/api/admin/overview')).data.live.realtime;
    assert.equal(rt.sfu.on, true);
    assert.equal(rt.sfu.ready, true);
    assert.equal(rt.turn.on, true);
    assert.equal(rt.usedBytes, Math.round((billed / 1000) * BYTES_PER_SEC));
    assert.equal(rt.maxBytes, 900e9);

    // Le créateur republie (nouvelle session) : les spectateurs se reconnectent
    const pub2 = await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS });
    assert.equal(pub2.status, 200);
    assert.equal((await viewers[1].get(`/api/live/${id}/poll?peer=${joins[1].peer}`)).data.resync, null); // pas encore relié
    await host.get(`/api/live/${id}/host?sfu=1`);
    assert.equal((await viewers[1].get(`/api/live/${id}/poll?peer=${joins[1].peer}`)).data.resync, 'again');
    // Liaison du créateur perdue : retour à l'image directe
    await host.get(`/api/live/${id}/host?sfu=0`);
    assert.equal((await viewers[2].get(`/api/live/${id}/poll?peer=${joins[2].peer}`)).data.resync, 'again');
    const back = await viewers[2].post(`/api/live/${id}/join`, { peer: joins[2].peer });
    assert.equal(back.data.sfu, null);
    // Image directe : places du téléphone du créateur (1), les spectateurs par Cloudflare n'en prennent pas
    const full = await client(s.base).post(`/api/live/${id}/join`);
    assert.equal(full.status, 409);
    assert.match(full.data.error, /complet \(1 spectateur\)/);
    // Un spectateur de la diffusion qui repasse en image directe n'y a pas de place réservée…
    const noRoom = await viewers[1].post(`/api/live/${id}/join`, { peer: joins[1].peer });
    assert.equal(noRoom.status, 409);
    assert.equal(noRoom.data.code, 'LIVE_FULL');
    // … mais celui qui reçoit déjà l'image directe garde la sienne en se reconnectant
    assert.equal((await viewers[2].post(`/api/live/${id}/join`, { peer: joins[2].peer })).status, 200);
  } finally {
    await s.close();
  }
});

test('diffusion SFU : pannes, piste absente et refus du téléphone', async () => {
  const cf = fakeRealtime();
  const s = await startServer({ cfRealtime: cf.config }, { cfFetch: cf.fetch });
  try {
    const host = await signup(s.base, 'down_host');
    const id = (await host.post('/api/live', { title: 'Pannes' })).data.live.id;
    // Piste absente chez Cloudflare (session du créateur effacée) : spectateur en image directe
    await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS });
    await host.get(`/api/live/${id}/host?sfu=1`);
    for (const v of cf.sessions.values()) v.tracks.clear();
    const lost = await client(s.base).post(`/api/live/${id}/join`);
    assert.equal(lost.status, 200);
    assert.equal(lost.data.sfu, null);
    assert.equal(lost.data.noSfu, true);
    assert.match((await host.get('/api/admin/overview')).data.live.realtime.sfu.lastError, /not_found_track_error/);
    // Téléphone qui n'y arrive pas : il demande l'image directe
    const p2p = await client(s.base).post(`/api/live/${id}/join`, { p2p: 1 });
    assert.equal(p2p.data.sfu, null);
    assert.equal(p2p.data.noSfu, undefined);
    // Cloudflare en panne : 503, puis pause après 3 échecs (plus de diffusion proposée)
    cf.state.down = true;
    for (let i = 0; i < 3; i++) assert.equal((await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS })).status, 503);
    const rt = (await host.get('/api/admin/overview')).data.live.realtime;
    assert.equal(rt.sfu.ready, false);
    assert.ok(rt.sfu.pausedUntil > Date.now());
    cf.state.down = false;
    const restart = await host.post('/api/live', { title: 'Après la panne' });
    assert.equal(restart.data.sfu, null); // en pause : image directe
    const calls = cf.log.length;
    assert.equal((await host.post(`/api/live/${restart.data.live.id}/sfu`, { sdp: OFFER, tracks: TRACKS })).status, 503);
    assert.equal(cf.log.length, calls); // aucun appel pendant la pause
  } finally {
    await s.close();
  }
});

test('plafond du mois : au-delà, ni diffusion ni relais', async () => {
  const cf = fakeRealtime();
  const s = await startServer({ cfRealtime: { ...cf.config, maxBytes: 5e6 } }, { cfFetch: cf.fetch });
  try {
    const host = await signup(s.base, 'cap_host');
    const start = await host.post('/api/live', { title: 'Plafond' });
    assert.ok(start.data.sfu);
    const id = start.data.live.id;
    await host.post(`/api/live/${id}/sfu`, { sdp: OFFER, tracks: TRACKS });
    await host.get(`/api/live/${id}/host?sfu=1`);
    const v = client(s.base);
    const j = await v.post(`/api/live/${id}/join`);
    assert.ok(j.data.sfu);
    // 30 s regardées à 200 ko/s : 6 Mo, au-dessus du plafond de 5 Mo
    await s.ctx.db.run('UPDATE lives SET last_beat = ? WHERE id = ?', Date.now() - 30e3, id);
    await host.get(`/api/live/${id}/host?sfu=1`);
    const rt = (await host.get('/api/admin/overview')).data.live.realtime;
    assert.ok(rt.usedBytes >= 5e6, String(rt.usedBytes));
    const late = await client(s.base).post(`/api/live/${id}/join`);
    assert.equal(late.data.sfu, null);
    assert.equal(late.data.noSfu, undefined);
    assert.ok(!late.data.iceServers.some((x) => x.username)); // plus de relais
    assert.equal((await v.get(`/api/live/${id}/poll?peer=${late.data.peer}`)).data.resync, null);
    const next = await host.post('/api/live', { title: 'Le mois prochain' });
    assert.equal(next.data.sfu, null);
    assert.equal((await host.post(`/api/live/${next.data.live.id}/sfu`, { sdp: OFFER, tracks: TRACKS })).status, 503);
  } finally {
    await s.close();
  }
});

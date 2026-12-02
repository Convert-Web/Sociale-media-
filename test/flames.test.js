'use strict';
// Flammes 🔥 des messages privés : un jour écrit à deux (+1), une vidéo chacun (la journée compte
// double), réponse éclair (+1), rallumage le lendemain d'un oubli (une fois par semaine), paliers,
// record, félicitations une seule fois, rappel du soir.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup, parisAt } = require('./helpers');
const F = require('../src/flames');

let srv;
let base;
const pushes = [];
before(async () => {
  srv = await startServer({}, { pushSender: async (sub, body) => pushes.push({ endpoint: sub.endpoint, ...JSON.parse(body) }) });
  base = srv.base;
});
after(async () => srv.close());

let n = 0;
async function pair() {
  n += 1;
  const a = await signup(base, `fl_a${n}`, { displayName: `Alex${n}` });
  const b = await signup(base, `fl_b${n}`, { displayName: `Bea${n}` });
  return { a, b, ia: a.user.id, ib: b.user.id, nb: `fl_b${n}`, na: `fl_a${n}` };
}
let vid = 0;
const put = (from, to, t, video = false) =>
  srv.ctx.db.run('INSERT INTO messages (sender_id, recipient_id, body, video_id, created_at) VALUES (?, ?, ?, ?, ?)', from, to, video ? '' : 'coucou', video ? String(++vid).padStart(32, 'a') : null, t);
// Calculs à heure fixe : aujourd'hui 18 h (heure de Paris)
const NOW = parisAt(0, 18);
const at = (daysAgo, h, m = 0) => parisAt(daysAgo, h, m, NOW);
const flame = async (p, now = NOW) => (await F.flamesFor(srv.ctx, p.ia, [p.ib], now)).get(p.ib) || null;
async function textDay(p, d, when = at) {
  await put(p.ia, p.ib, when(d, 10));
  await put(p.ib, p.ia, when(d, 11));
}
async function videoDay(p, d, gapMin = 180) {
  await put(p.ia, p.ib, at(d, 9), true);
  await put(p.ib, p.ia, at(d, 9, gapMin), true);
}

test('un jour écrit à deux : +1 ; palier et prochain palier', async () => {
  const p = await pair();
  for (const d of [2, 1, 0]) await textDay(p, d);
  const st = await flame(p);
  assert.equal(st.flames, 3);
  assert.equal(st.days, 3);
  assert.equal(st.level.key, 'flamme');
  assert.equal(st.level.emoji, '🔥');
  assert.deepEqual(st.next, { emoji: '💥', name: 'Brasier', min: 10, left: 7 });
  assert.equal(st.atRisk, false);
  // Un seul jour écrit : pas encore de flamme
  const q = await pair();
  await textDay(q, 0);
  assert.equal(await flame(q), null);
  // Aujourd'hui, un seul des deux a écrit : la flamme tient, mais s'éteint à minuit
  const r = await pair();
  await textDay(r, 2);
  await textDay(r, 1);
  await put(r.ia, r.ib, at(0, 9));
  const risk = await flame(r);
  assert.equal(risk.flames, 2);
  assert.equal(risk.atRisk, true);
  assert.equal(risk.mine, true);
  assert.equal(risk.theirs, false);
});

test('vidéos : la journée compte double ; réponse éclair en moins d’une heure : +1', async () => {
  const p = await pair();
  await videoDay(p, 1, 180); // 3 h d'écart : 2
  await videoDay(p, 0, 20); // 20 min d'écart : 3
  const st = await flame(p);
  assert.equal(st.flames, 5);
  assert.equal(st.days, 2);
  assert.equal(st.boosts, 2);
  assert.equal(st.quicks, 1);
  assert.equal(st.boosted, true);
  assert.equal(st.quick, true);
  assert.equal(st.todayPoints, 3);
  // Vidéo reçue il y a 20 minutes, pas encore de réponse : la réponse éclair est possible jusqu'à…
  const q = await pair();
  const sent = NOW - 20 * 60e3;
  await put(q.ib, q.ia, sent, true);
  const open = await flame(q);
  assert.equal(open.flames, 0);
  assert.equal(open.videoThem, true);
  assert.equal(open.videoMine, false);
  assert.equal(open.quickUntil, sent + F.QUICK_MS);
  // … mais plus au bout d'une heure
  assert.equal((await flame(q, sent + F.QUICK_MS + 1000)).quickUntil, null);
});

test('un jour oublié : la flamme s’éteint ; une vidéo chacun le lendemain la rallume', async () => {
  const p = await pair();
  await textDay(p, 3);
  await textDay(p, 2);
  // Avant l'oubli : la flamme est allumée (et fêtée une fois)
  const before = await flame(p, at(2, 18));
  assert.equal(before.flames, 2);
  assert.equal((await F.celebrate(srv.ctx, p.ia, p.ib, before, at(2, 18))).kind, 'lit');
  // Hier : personne n'a écrit. Aujourd'hui : la flamme est éteinte, mais encore rallumable
  const gone = await flame(p);
  assert.equal(gone.flames, 0);
  assert.equal(gone.level, null);
  assert.deepEqual(gone.gone, { flames: 2, level: { index: 1, key: 'flamme', emoji: '🔥', name: 'Flamme', min: 2 } });
  // Une vidéo chacun aujourd'hui : rallumée, l'oubli est pardonné
  await videoDay(p, 0, 120);
  const back = await flame(p);
  assert.equal(back.flames, 4); // 1 + 1 + (oubli) + 2
  assert.equal(back.days, 3);
  assert.equal(back.revives, 1);
  assert.equal(back.revivedToday, true);
  assert.equal(back.gone, null);
  const party = await F.celebrate(srv.ctx, p.ia, p.ib, back, NOW);
  assert.equal(party.kind, 'revive');
  assert.equal(await F.celebrate(srv.ctx, p.ia, p.ib, back, NOW), null); // une seule fois
  // Deux jours oubliés : rien à rallumer
  const q = await pair();
  await textDay(q, 4);
  await textDay(q, 3);
  assert.equal(await flame(q), null);
});

test('un seul rallumage par semaine', async () => {
  const p = await pair();
  // 9, 8 écrits ; 7 oublié ; 6 vidéos ; 5, 4 écrits ; 3 oublié ; 2 vidéos ; 1, 0 écrits
  for (const d of [9, 8, 5, 4, 1, 0]) await textDay(p, d);
  await videoDay(p, 6);
  await videoDay(p, 2);
  const st = await flame(p);
  // Le jour 3 est pardonné (le plus récent), pas le jour 7 (moins d'une semaine plus tôt)
  assert.equal(st.revives, 1);
  assert.equal(st.days, 6);
  assert.equal(st.flames, 8); // 1 + 1 + 2 + 1 + 1 + 2
});

test('paliers : 💥 Brasier à 10, record de la paire', async () => {
  const p = await pair();
  for (let d = 9; d >= 0; d--) await textDay(p, d);
  const st = await flame(p);
  assert.equal(st.flames, 10);
  assert.equal(st.level.key, 'brasier');
  assert.equal(st.level.index, 2);
  assert.equal(st.next.name, 'Comète');
  assert.equal(st.next.left, 20);
  assert.equal(st.best, 10);
  // Le record reste quand la flamme s'éteint
  const later = await flame(p, NOW + 3 * 86400e3);
  assert.equal(later, null);
  const row = await srv.ctx.db.get('SELECT best FROM flames WHERE user_id = ? AND other_id = ?', p.ib, p.ia);
  assert.equal(row.best, 10);
});

test('dans l’application : flamme du jour et félicitations une seule fois', async () => {
  const p = await pair();
  const real = (d, h) => parisAt(d, h);
  await textDay(p, 1, real);
  await p.a.post(`/api/conversations/${p.nb}`, { body: 'Salut !' });
  const r = await p.b.post(`/api/conversations/${p.na}`, { body: 'Coucou !' });
  assert.equal(r.data.streak.flames, 2);
  assert.equal(r.data.celebration.kind, 'lit');
  assert.equal(r.data.celebration.level.key, 'flamme');
  const openA = await p.a.get(`/api/conversations/${p.nb}`);
  assert.equal(openA.data.celebration.kind, 'lit');
  assert.equal((await p.a.get(`/api/conversations/${p.nb}`)).data.celebration, null);
  // Huit jours de plus derrière : 💥 Brasier, fêté une fois
  for (let d = 2; d <= 9; d++) await textDay(p, d, real);
  const up = await p.a.get(`/api/conversations/${p.nb}`);
  assert.equal(up.data.streak.flames, 10);
  assert.equal(up.data.celebration.kind, 'level');
  assert.equal(up.data.celebration.level.name, 'Brasier');
  assert.equal((await p.a.get(`/api/conversations/${p.nb}`)).data.celebration, null);
  // Liste des conversations : la flamme et son palier
  const list = await p.a.get('/api/conversations');
  const conv = list.data.conversations.find((c) => c.user.username === p.nb);
  assert.equal(conv.streak.level.emoji, '💥');
});

test('rappel du soir : à celui qui n’a pas encore écrit, une fois ; flamme à rallumer : aux deux', async () => {
  const p = await pair();
  const real = (d, h) => parisAt(d, h);
  for (const d of [3, 2, 1]) await textDay(p, d, real);
  await put(p.ia, p.ib, Date.now() - 1000);
  const { db } = srv.ctx;
  for (const [u, ep] of [[p.ia, 'https://push.exemple/alex'], [p.ib, 'https://push.exemple/bea']]) {
    await db.run('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)', u, ep, 'k', 'a', Date.now());
  }
  pushes.length = 0;
  assert.equal(await F.reminders(srv.ctx), 1);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].endpoint, 'https://push.exemple/bea');
  assert.match(pushes[0].title, /^⏳ Ta flamme 🔥 3 s’éteint ce soir$/);
  assert.match(pushes[0].body, /Alex\d+ avant minuit/);
  assert.equal(pushes[0].url, `/messages/${p.na}`);
  assert.equal(await F.reminders(srv.ctx), 0); // pas deux fois le même jour
  // Flamme éteinte hier, rallumable aujourd'hui : les deux sont prévenus
  const q = await pair();
  for (const d of [4, 3, 2]) await textDay(q, d, real);
  for (const [u, ep] of [[q.ia, 'https://push.exemple/q-alex'], [q.ib, 'https://push.exemple/q-bea']]) {
    await db.run('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)', u, ep, 'k', 'a', Date.now());
  }
  pushes.length = 0;
  await F.reminders(srv.ctx);
  const gone = pushes.filter((x) => x.endpoint.startsWith('https://push.exemple/q-'));
  assert.equal(gone.length, 2);
  assert.ok(gone.every((x) => /^🕯️ Ta flamme 🔥 3 s’est éteinte$/.test(x.title)));
});

test('félicitations justes : une flamme déjà bien partie n’est pas « allumée » ; record seulement quand une nouvelle flamme dépasse l’ancienne', async () => {
  // Flamme de 9 jours vue pour la première fois : pas de « La flamme est allumée ! »
  const p = await pair();
  for (let d = 9; d >= 1; d--) await textDay(p, d);
  const nine = await flame(p);
  assert.equal(nine.flames, 9);
  assert.equal(await F.celebrate(srv.ctx, p.ia, p.ib, nine, NOW), null);
  // Le lendemain matin de 💥 : franchi dans la journée, fêté ; pas de « record » (même flamme)
  await textDay(p, 0);
  const ten = await flame(p);
  const up = await F.celebrate(srv.ctx, p.ia, p.ib, ten, NOW);
  assert.equal(up.kind, 'level');
  assert.equal(up.level.key, 'brasier');
  assert.equal(up.record, undefined);
  // Ancienne flamme de 6, éteinte ; une nouvelle la dépasse : « Nouveau record ! » chez les deux
  const q = await pair();
  for (let d = 30; d >= 25; d--) await textDay(q, d);
  await flame(q, at(25, 20)); // record de 6 noté à l'époque
  for (let d = 6; d >= 0; d--) await textDay(q, d);
  const seven = await flame(q);
  assert.equal(seven.flames, 7);
  assert.equal(seven.best, 7);
  const rec = await F.celebrate(srv.ctx, q.ia, q.ib, seven, NOW);
  assert.equal(rec.kind, 'record');
  assert.equal(rec.record, true);
  assert.equal(await F.celebrate(srv.ctx, q.ia, q.ib, seven, NOW), null); // une seule fois
  const other = (await F.flamesFor(srv.ctx, q.ib, [q.ia], NOW)).get(q.ia);
  assert.equal((await F.celebrate(srv.ctx, q.ib, q.ia, other, NOW)).kind, 'record'); // et chez l'autre
});

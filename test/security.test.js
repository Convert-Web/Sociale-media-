'use strict';
// Sécurité : un compte par numéro de téléphone, sons des vidéos privées, limites d'envoi,
// essais de mots de passe, compte administrateur.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { normalizePhone, createSmsSender } = require('../src/phone');
const { assertPublicUrl } = require('../src/journal');
const { startServer, client, signup, publishVideo, fakeMp4, nextPhone } = require('./helpers');

let srv;
let base;
before(async () => {
  srv = await startServer();
  base = srv.base;
});
after(async () => srv.close());

const form = (username, extra = {}) => ({ username, email: `${username}@exemple.fr`, password: 'motdepasse1', birthdate: '2000-05-12', terms: true, ...extra });

function openVideo(c, fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ mime: 'video/mp4', duration: 8, ...fields })) fd.append(k, String(v));
  return c.post('/api/videos', fd);
}
const putChunk = (url, c, id, idx, body) => fetch(`${url}/api/videos/${id}/chunks/${idx}`, { method: 'PUT', headers: { 'x-vibz': '1', cookie: c.cookie, 'content-type': 'application/octet-stream' }, body });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
function sendPhoto(c) {
  const fd = new FormData();
  fd.append('image', new Blob([PNG], { type: 'image/png' }), 'photo.png');
  return c.post('/api/media', fd);
}

test('le premier administrateur parti, sa place ne revient pas au prochain inscrit', async () => {
  const boss = await signup(base, 'patronne');
  assert.equal(boss.user.isAdmin, true);
  assert.equal((await boss.del('/api/me', { password: 'motdepasse1' })).status, 200);
  const next = await signup(base, 'suivant');
  assert.equal(next.user.isAdmin, false);
});

test('téléphone : toutes les écritures d’un même numéro donnent le même', () => {
  for (const s of ['06 12 34 56 78', '+33 6 12 34 56 78', '0033612345678', '+33 (0)6 12 34 56 78', '+33 06.12.34.56.78', '06-12-34-56-78']) {
    assert.equal(normalizePhone(s), '+33612345678', s);
  }
  // Numéro copié depuis les contacts : caractères invisibles, espaces insécables, tirets typographiques
  for (const s of ['\u202a+33 6 12 34 56 78\u202c', '+33\u00a06\u00a012\u202f34\u00a056\u00a078', '06\u201112\u201134\u201356\u201178', '(+33) 6 12 34 56 78', '(0033) 612345678', '\u200e06 12 34 56 78']) {
    assert.equal(normalizePhone(s), '+33612345678', JSON.stringify(s));
  }
  assert.equal(normalizePhone('0690 12 34 56'), '+590690123456');
  assert.equal(normalizePhone('+590 690 12 34 56'), '+590690123456');
  assert.equal(normalizePhone('+590 0690 12 34 56'), '+590690123456');
  assert.equal(normalizePhone('0692 12 34 56'), '+262692123456');
  assert.equal(normalizePhone('+32 0470 12 34 56'), normalizePhone('+32 470 12 34 56'));
  assert.equal(normalizePhone('+1 514 555 0199'), '+15145550199');
  for (const s of ['', '01 23 45 67 89', '+33 1 23 45 67 89', '123456', '06 12 34 56', '6 12 34 56 78', 'abc0612345678', '+0612345678', null, 612345678, '+1234567890123456']) {
    assert.equal(normalizePhone(s), null, String(s));
  }
});

test('inscription : numéro obligatoire, un seul compte par numéro, jamais gardé en clair', async () => {
  const c = client(base);
  const none = await c.post('/api/auth/signup', form('sansnum'));
  assert.equal(none.status, 400);
  assert.equal(none.data.code, 'PHONE_INVALID');
  const first = await c.post('/api/auth/signup', form('unique', { phone: '07 11 22 33 44' }));
  assert.equal(first.status, 201);
  const again = await client(base).post('/api/auth/signup', form('doublon', { phone: '+33 (0)7 11 22 33 44' }));
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'PHONE_TAKEN');
  // Deux inscriptions envoyées en même temps avec le même numéro : une seule passe
  const race = await Promise.all(['course_a', 'course_b', 'course_c'].map((u) => client(base).post('/api/auth/signup', form(u, { phone: '07 55 66 77 88' }))));
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409, 409]);
  const row = await srv.ctx.db.get("SELECT * FROM users WHERE username = 'unique'");
  assert.ok(!JSON.stringify(row).includes('711223344'));
  const exported = await c.get('/api/me/export');
  assert.equal(exported.data.profile.phone_registered, true);
  assert.ok(!JSON.stringify(exported.data).includes(row.phone_hash));
  // Compte supprimé : le numéro redevient disponible
  await c.del('/api/me', { password: 'motdepasse1' });
  assert.equal((await client(base).post('/api/auth/signup', form('retour', { phone: '0711223344' }))).status, 201);
});

test('vérification par SMS (activée) : code obligatoire, essais et envois limités', async () => {
  const sent = [];
  const s = await startServer({ phone: { ...config.phone, verify: true, countries: ['33'] } }, { smsSender: async (m) => sent.push(m) });
  try {
    const c = client(s.base);
    assert.equal((await c.get('/api/session')).data.config.phoneVerification, true);
    const without = await c.post('/api/auth/signup', form('sms', { phone: '06 22 22 22 01' }));
    assert.equal(without.data.code, 'SMS_CODE');
    assert.equal((await c.post('/api/auth/phone/code', { phone: '06 22 22 22 01' })).status, 200);
    assert.equal(sent[0].to, '+33622222201');
    const code = /\b(\d{6})\b/.exec(sent[0].text)[1];
    const wrong = code === '000000' ? '000001' : '000000';
    assert.equal((await c.post('/api/auth/signup', form('sms', { phone: '0622222201', smsCode: wrong }))).data.code, 'SMS_CODE');
    // Le code d'un numéro ne vaut pas pour un autre
    assert.equal((await c.post('/api/auth/signup', form('sms', { phone: '0622222202', smsCode: code }))).data.code, 'SMS_CODE');
    assert.equal((await c.post('/api/auth/signup', form('sms', { phone: '0622222201', smsCode: code }))).status, 201);
    // Pas de rafale vers le même numéro, pas de pays non prévu
    assert.equal((await c.post('/api/auth/phone/code', { phone: '0622222201' })).data.code, 'SMS_LIMIT');
    assert.equal((await c.post('/api/auth/phone/code', { phone: '+44 7700 900123' })).data.code, 'PHONE_COUNTRY');
    // Après 5 essais faux, le code ne vaut plus rien, même juste
    await c.post('/api/auth/phone/code', { phone: '0622222203' });
    const good = /\b(\d{6})\b/.exec(sent.at(-1).text)[1];
    const bad = good === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i++) await c.post('/api/auth/signup', form('sms2', { phone: '0622222203', smsCode: bad }));
    assert.equal((await c.post('/api/auth/signup', form('sms2', { phone: '0622222203', smsCode: good }))).data.code, 'SMS_CODE');
    // Limite par adresse
    const answers = [];
    for (let i = 10; i < 25; i++) answers.push((await c.post('/api/auth/phone/code', { phone: `06222222${i}` })).status);
    assert.equal(answers.filter((x) => x === 200).length, 8); // 10 par jour et par adresse, 2 déjà envoyés
  } finally {
    await s.close();
  }
});

test('sons : le fichier d’une vidéo privée, réservée aux amis ou d’un compte privé ne sort pas', async () => {
  const owner = await signup(base, 'secrete');
  const secret = await publishVideo(base, owner, 'rien que moi', { privacy: 'private' });
  const friends = await publishVideo(base, owner, 'amis', { privacy: 'friends' });
  const guest = client(base);
  const thief = await signup(base, 'curieux');
  for (const p of [secret, friends]) {
    assert.ok(p.sound.url, 'son auteur garde son son');
    assert.equal((await guest.get(`/api/sounds/${p.sound.id}`)).status, 404);
    assert.equal((await thief.get(`/api/sounds/${p.sound.id}`)).status, 404);
    assert.equal((await thief.post(`/api/sounds/${p.sound.id}/favorite`)).status, 404);
    assert.equal((await owner.get(`/api/sounds/${p.sound.id}`)).data.sound.url, p.sound.url);
    // Reprendre le son : refusé
    const open = await openVideo(thief, { size: 4096 });
    await putChunk(base, thief, open.data.id, 0, fakeMp4());
    await thief.post(`/api/videos/${open.data.id}/complete`);
    assert.equal((await thief.post('/api/posts', { videoId: open.data.id, soundId: p.sound.id })).status, 400);
    await thief.del(`/api/videos/${open.data.id}`);
  }
  // Vidéo publique reprise par quelqu'un, puis rendue privée : son fichier et son aperçu disparaissent
  const open1 = await publishVideo(base, owner, 'publique');
  assert.ok((await guest.get(`/api/sounds/${open1.sound.id}`)).data.sound.url);
  const reuse = await publishVideo(base, thief, 'reprise', { soundId: open1.sound.id });
  assert.equal(reuse.sound.id, open1.sound.id);
  assert.equal((await owner.patch(`/api/posts/${open1.id}`, { privacy: 'private' })).status, 200);
  const after1 = await guest.get(`/api/sounds/${open1.sound.id}`);
  assert.equal(after1.status, 200);
  assert.equal(after1.data.sound.url, null);
  assert.equal(after1.data.sound.postId, null);
  assert.equal((await guest.get(`/api/posts/${reuse.id}`)).data.post.sound.url, null);
  assert.equal((await thief.post(`/api/sounds/${open1.sound.id}/favorite`)).status, 400, 'pas de favori sur un son qui n’est plus réutilisable');
  for (const u of ['/api/sounds', '/api/search?type=sounds&q=secrete']) {
    assert.ok(!JSON.stringify((await guest.get(u)).data).includes('/media/v/'), u);
  }
  // Compte privé : même son abonné ne reçoit pas le fichier par les sons
  const open2 = await publishVideo(base, owner, 'avant');
  await owner.patch('/api/me/settings', { privateAccount: true });
  assert.equal((await guest.get(`/api/sounds/${open2.sound.id}`)).status, 404);
});

test('vues, temps regardé et mentions : rien sur une publication qu’on ne peut pas voir', async () => {
  const a = await signup(base, 'discrete');
  const b = await signup(base, 'cite');
  const p = await publishVideo(base, a, 'coucou @cite', { privacy: 'friends' });
  assert.equal((await client(base).post(`/api/posts/${p.id}/view`)).status, 404);
  assert.equal((await b.post(`/api/posts/${p.id}/watch`, { ms: 1000 })).status, 404);
  assert.equal((await a.post(`/api/posts/${p.id}/view`)).status, 200);
  const notifs = await b.get('/api/notifications?type=mentions');
  assert.equal(notifs.data.notifications.length, 0);
});

test('story d’un compte privé : pas de « vue » par un inconnu', async () => {
  const a = await signup(base, 'story_privee');
  await a.patch('/api/me/settings', { privateAccount: true });
  const fd = new FormData();
  fd.append('image', new Blob([PNG], { type: 'image/png' }), 's.png');
  const story = (await a.post('/api/stories', fd)).data.story;
  const b = await signup(base, 'inconnu_story');
  assert.equal((await b.post(`/api/stories/${story.id}/view`)).status, 404);
});

test('vidéos : envois ouverts limités, place réservée selon ce qui arrive vraiment', async () => {
  const s = await startServer({ videoStorageBytes: 39 * 1024 * 1024, videoMaxBytes: 10 * 1024 * 1024 });
  try {
    await signup(s.base, 'chef_v');
    const a = await signup(s.base, 'envois');
    const opened = await Promise.all(Array.from({ length: 10 }, () => openVideo(a, { size: 2 * 1024 * 1024 })));
    assert.equal(opened.filter((r) => r.status === 201).length, 4);
    assert.ok(opened.filter((r) => r.status !== 201).every((r) => r.data.code === 'UPLOADS_PENDING'));
    for (const r of opened) if (r.status === 201) await a.del(`/api/videos/${r.data.id}`);
    // Un compte ne peut pas réserver plus de 3 vidéos de poids maximal
    const big = [];
    for (let i = 0; i < 4; i++) big.push(await openVideo(a, { size: 10 * 1024 * 1024 }));
    assert.deepEqual(big.map((r) => r.status), [201, 201, 201, 429]);
    for (const r of big) if (r.status === 201) await a.del(`/api/videos/${r.data.id}`);
    // Envoi « pendant la préparation » : estimation minimale, la place suit les morceaux reçus
    const live = await openVideo(a, { streaming: 1, estimate: 1 });
    const chunk = Buffer.alloc(1024 * 1024, 7);
    assert.equal((await putChunk(s.base, a, live.data.id, 0, fakeMp4(1024 * 1024))).status, 200);
    assert.equal((await putChunk(s.base, a, live.data.id, 5, chunk)).status, 200);
    const row = await s.ctx.db.get('SELECT size FROM videos WHERE id = ?', live.data.id);
    assert.equal(row.size, 6 * 1024 * 1024);
    // Espace plein : le morceau en trop est refusé
    const other = await signup(s.base, 'autre_v');
    for (let i = 0; i < 3; i++) assert.equal((await openVideo(other, { size: 10 * 1024 * 1024 })).status, 201);
    const full = await putChunk(s.base, a, live.data.id, 9, chunk);
    assert.equal(full.status, 409); // 10 + 30 Mo : au-delà des 39 Mo
    assert.equal((await full.json()).code, 'VIDEO_STORAGE_FULL');
    // Envoi interrompu depuis longtemps : libéré quand le compte en a besoin
    await s.ctx.db.run('UPDATE videos SET created_at = ? WHERE owner_id = ?', Date.now() - 3 * 3600 * 1000, other.user.id);
    assert.equal((await openVideo(other, { size: 1024 * 1024 })).status, 201);
    const third = await signup(s.base, 'tiers_v');
    assert.equal((await openVideo(third, { size: 39 * 1024 * 1024 })).status, 413);
  } finally {
    await s.close();
  }
});

test('vidéos : plus aucun morceau accepté après la finalisation', async () => {
  const a = await signup(base, 'apres_fin');
  const open = await openVideo(a, { size: 4096 });
  await putChunk(base, a, open.data.id, 0, fakeMp4());
  assert.equal((await a.post(`/api/videos/${open.data.id}/complete`)).status, 200);
  assert.equal((await putChunk(base, a, open.data.id, 0, fakeMp4())).status, 404);
});

test('SMS : un seul SMS par code (pas d’Unicode inutile)', async () => {
  const send = createSmsSender({ phone: { verify: true, sender: 'AURUM' }, mail: { brevoKey: 'cle-de-test' } });
  const real = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return new Response('{}', { status: 201 });
  };
  try {
    await send({ to: '+33612345678', text: 'AURUM : ton code est 123456. Valable 10 minutes. Ne le partage avec personne.' });
    await send({ to: '+33612345678', text: 'Réseau : ton code est 123456.' });
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(bodies.map((b) => b.unicodeEnabled), [false, true]);
  assert.equal(bodies[0].recipient, '33612345678');
});

test('photos publiées par la version précédente encore en service : jamais effacées', async () => {
  const a = await signup(base, 'pendant');
  const url = (await sendPhoto(a)).data.url;
  // La version précédente publie sans connaître « pending » : elle retire seulement le propriétaire
  const id = url.split('/').pop().split('.')[0];
  await srv.ctx.db.run('UPDATE media SET owner_id = NULL, created_at = ? WHERE id = ?', Date.now() - 48 * 3600e3, id);
  const forgotten = (await sendPhoto(a)).data.url;
  await srv.ctx.db.run('UPDATE media SET created_at = ? WHERE id = ?', Date.now() - 48 * 3600e3, forgotten.split('/').pop().split('.')[0]);
  await sendPhoto(a);
  assert.equal((await fetch(base + url)).status, 200);
  assert.equal((await fetch(base + forgotten)).status, 404, 'jamais publiée depuis 48 h : effacée');
});

test('photos jamais publiées : 40 au plus par compte, les publiées sont gardées', async () => {
  const a = await signup(base, 'photos');
  const kept = (await sendPhoto(a)).data.url;
  assert.equal((await a.post('/api/posts', { images: [kept] })).status, 201);
  const cover = (await sendPhoto(a)).data.url;
  await publishVideo(base, a, 'avec couverture', { cover });
  for (let i = 0; i < 45; i++) await sendPhoto(a);
  const { n } = await srv.ctx.db.get('SELECT COUNT(*) AS n FROM media WHERE pending = 1 AND owner_id = ?', a.user.id);
  assert.equal(n, 40);
  assert.equal((await fetch(base + kept)).status, 200);
  assert.equal((await fetch(base + cover)).status, 200);
});

test('mot de passe : 30 essais envoyés ensemble, 8 vérifiés au plus puis le compte est bloqué', async () => {
  await signup(base, 'cible');
  const tries = await Promise.all(Array.from({ length: 30 }, (_, i) => client(base).post('/api/auth/login', { login: 'cible', password: `faux-essai-${i}` })));
  assert.ok(tries.filter((r) => r.status === 401).length <= 8);
  assert.ok(tries.every((r) => r.status === 401 || r.status === 429));
  const right = await client(base).post('/api/auth/login', { login: 'cible', password: 'motdepasse1' });
  assert.equal(right.data.code, 'LOCKED');
});

test('notifications du téléphone : adresses internes refusées, 10 appareils au plus', async () => {
  const a = await signup(base, 'appareils');
  const keys = { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) };
  for (const endpoint of ['https://127.0.0.1/x-abonnement', 'https://[::1]/x-abonnement', 'https://localhost/x-abonnement', 'https://service.internal/x', 'https://push.exemple.fr:8443/x', 'http://push.exemple.fr/x', 'https://2130706433/x-abonnement']) {
    assert.equal((await a.post('/api/push/subscribe', { endpoint, keys })).status, 400, endpoint);
  }
  for (let i = 0; i < 13; i++) assert.equal((await a.post('/api/push/subscribe', { endpoint: `https://push.exemple.fr/appareil-${i}`, keys })).status, 201);
  const { n } = await srv.ctx.db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', a.user.id);
  assert.equal(n, 10);
});

test('adresses lues par le serveur : réseau interne refusé, même écrit en IPv6', async () => {
  const local = process.env.VIBZ_ALLOW_LOCAL_FETCH;
  delete process.env.VIBZ_ALLOW_LOCAL_FETCH;
  try {
    for (const u of ['http://127.0.0.1/', 'http://169.254.169.254/', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:172.16.0.1]/', 'http://[::1]/', 'http://[fe90::1]/', 'http://[fd00::1]/']) {
      await assert.rejects(assertPublicUrl(u), undefined, u);
    }
    await assertPublicUrl('http://93.184.216.34/');
    await assertPublicUrl('http://[2606:4700::1111]/');
  } finally {
    if (local !== undefined) process.env.VIBZ_ALLOW_LOCAL_FETCH = local;
  }
});

test('LIVE : des visiteurs sans compte ne prennent pas toutes les places', async () => {
  const s = await startServer({ liveMaxViewers: 5 });
  try {
    const host = await signup(s.base, 'hote');
    const live = (await host.post('/api/live', { title: 'test' })).data.live;
    const guests = [];
    for (let i = 0; i < 6; i++) guests.push((await client(s.base).post(`/api/live/${live.id}/join`)).status);
    assert.deepEqual(guests, [200, 200, 200, 200, 409, 409]);
    const member = await signup(s.base, 'membre_live', { phone: nextPhone() });
    assert.equal((await member.post(`/api/live/${live.id}/join`)).status, 200);
  } finally {
    await s.close();
  }
});

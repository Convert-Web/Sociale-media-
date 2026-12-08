'use strict';
// Vidéos dans Cloudflare R2 : signature (exemples AWS), envoi direct par parties, reprise,
// vérifications, lecture (adresses signées, morceaux), messages privés, corbeille, plafonds, repli
// dans la base et déplacement des vidéos existantes. R2 est simulé en mémoire (signatures vérifiées).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, client, signup, publishVideo, fakeMp4 } = require('./helpers');
const { signer, createR2 } = require('../src/r2');
const V = require('../src/videos');
const { fakeR2 } = require('./fake-r2');

const MB = 1024 * 1024;
const PART = 8 * MB;

async function withR2(fn, { r2 = {}, fake = fakeR2() } = {}) {
  const srv = await startServer({ r2: { ...fake.config, ...r2 } }, { r2Fetch: fake.fetch });
  try {
    await fn(srv, fake);
  } finally {
    await srv.close();
  }
}

// Vidéo « MP4 » de n octets (signature ftyp), contenu distinct partout
function mp4(n) {
  const buf = crypto.randomBytes(n);
  buf.writeUInt32BE(32, 0);
  buf.write('ftypisom', 4, 'ascii');
  return buf;
}

// Ouverture d'un envoi (direct=1 : le téléphone sait envoyer à R2)
async function open(c, buf, { direct = true } = {}) {
  const fd = new FormData();
  fd.append('mime', 'video/mp4');
  fd.append('size', String(buf.length));
  fd.append('duration', '12');
  fd.append('width', '1080');
  fd.append('height', '1920');
  if (direct) fd.append('direct', '1');
  return c.post('/api/videos', fd);
}
// Le téléphone envoie une partie directement à R2 (adresse signée)
const sendPart = (fake, url, buf, i) => fake.fetch(url, { method: 'PUT', body: buf.subarray(i * PART, Math.min(buf.length, (i + 1) * PART)) });

// Envoi direct complet, puis publication
async function postDirect(c, fake, buf, body = 'Vidéo R2 #test') {
  const o = await open(c, buf);
  assert.equal(o.status, 201, JSON.stringify(o.data));
  assert.equal(o.data.direct, true);
  for (let i = 0; i < o.data.chunks; i++) assert.equal((await sendPart(fake, o.data.urls[i], buf, i)).status, 200);
  const done = await c.post(`/api/videos/${o.data.id}/complete`, { meta: { methode: 'originale' } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const post = await c.post('/api/posts', { videoId: o.data.id, body });
  assert.equal(post.status, 201, JSON.stringify(post.data));
  return { id: o.data.id, post: post.data.post };
}

test('R2 : signature AWS (exemples de la documentation) et réglages incomplets', () => {
  const s = signer({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' });
  const now = Date.UTC(2013, 4, 24);
  const host = 'examplebucket.s3.amazonaws.com';
  const url = s.presign({ method: 'GET', host, path: '/test.txt', expires: 86400, now });
  assert.ok(url.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), url);
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const get = s.sign({ method: 'GET', host, path: '/test.txt', headers: { Range: 'bytes=0-9' }, payloadHash: empty, now });
  assert.match(get.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  const put = s.sign({ method: 'PUT', host, path: '/test$file.text', headers: { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, payloadHash: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072', now });
  assert.match(put.authorization, /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
  assert.match(s.sign({ method: 'GET', host, path: '/', query: { lifecycle: '' }, payloadHash: empty, now }).authorization, /Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543$/);
  assert.match(s.sign({ method: 'GET', host, path: '/', query: { 'max-keys': '2', prefix: 'J' }, payloadHash: empty, now }).authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  // Sans les quatre réglages : pas de R2 (vidéos dans la base, comme avant)
  assert.equal(createR2({ r2: {} }), null);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(createR2({ r2: { accountId: 'a', bucket: 'b' } }), null);
  } finally {
    console.warn = warn;
  }
  const r2 = createR2({ r2: { accountId: 'acc', accessKeyId: 'k', secretAccessKey: 's', bucket: 'b' } });
  assert.equal(r2.host, 'acc.r2.cloudflarestorage.com');
  // Adresse de lecture fenêtrée : la même pendant la fenêtre, valable au moins ttl − fenêtre
  const t = Date.UTC(2026, 11, 8, 10, 17);
  const a = r2.presignGet('videos/x.mp4', { ttl: 9 * 3600, window: 3 * 3600e3, now: t });
  const b = r2.presignGet('videos/x.mp4', { ttl: 9 * 3600, window: 3 * 3600e3, now: t + 3600e3 });
  assert.equal(a.url, b.url);
  assert.ok(a.exp - t >= 6 * 3600e3);
});

test('R2 : sans réglages, le téléphone qui propose l’envoi direct envoie au serveur comme avant', async () => {
  const srv = await startServer();
  try {
    const c = await signup(srv.base);
    const o = await open(c, fakeMp4());
    assert.equal(o.status, 201);
    assert.equal(o.data.direct, undefined);
    assert.equal(o.data.chunkSize, MB);
    const post = await publishVideo(srv.base, c);
    assert.match(post.video.url, /^\/media\/v\/[a-f0-9]{32}\.mp4$/);
    assert.equal((await client(srv.base).get('/api/admin/overview')).status, 401);
  } finally {
    await srv.close();
  }
});

test('R2 : envoi direct par parties, reprise, vérifications, lecture directe et effacement', async () => {
  await withR2(async (srv, fake) => {
    const admin = await signup(srv.base); // premier compte : administration
    const c = await signup(srv.base);
    const buf = mp4(2 * PART + 123457); // 3 parties : 8 Mo, 8 Mo, et le reste
    const o = await open(c, buf);
    assert.equal(o.status, 201);
    assert.equal(o.data.direct, true);
    assert.equal(o.data.chunkSize, PART);
    assert.equal(o.data.chunks, 3);
    assert.equal(o.data.urls.length, 3);
    for (const u of o.data.urls) assert.ok(u.startsWith(`https://${fake.host}/aurum-videos/videos/${o.data.id}.mp4?`), u);
    const up = [...fake.uploads.values()][0];
    assert.equal(up.type, 'video/mp4');
    assert.match(up.cache, /immutable/);
    // Morceaux par le serveur : refusés pour un envoi direct
    const viaServer = await fetch(`${srv.base}/api/videos/${o.data.id}/chunks/0`, { method: 'PUT', headers: { 'x-vibz': '1', cookie: c.cookie }, body: buf.subarray(0, MB) });
    assert.equal(viaServer.status, 404);
    // Adresse signée modifiée (autre partie) : refusée par R2
    const forged = o.data.urls[0].replace('partNumber=1', 'partNumber=7');
    assert.equal((await fake.fetch(forged, { method: 'PUT', body: buf.subarray(0, 10) })).status, 403);
    // Parties 1 et 3 envoyées, puis coupure : finalisation refusée, la reprise sait ce qui manque
    assert.equal((await sendPart(fake, o.data.urls[0], buf, 0)).status, 200);
    assert.equal((await sendPart(fake, o.data.urls[2], buf, 2)).status, 200);
    assert.equal((await c.post(`/api/videos/${o.data.id}/complete`, {})).status, 409);
    const again = await c.get(`/api/videos/${o.data.id}/urls`);
    assert.equal(again.status, 200);
    assert.deepEqual(again.data.have, [0, 2]);
    assert.equal(again.data.urls.length, 3);
    assert.equal((await client(srv.base).get(`/api/videos/${o.data.id}/urls`)).status, 401);
    assert.equal((await (await signup(srv.base)).get(`/api/videos/${o.data.id}/urls`)).status, 404, 'envoi d’un autre compte');
    assert.equal((await sendPart(fake, again.data.urls[1], buf, 1)).status, 200);
    const done = await c.post(`/api/videos/${o.data.id}/complete`, { meta: { methode: 'originale' } });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.video.url, `/media/r/${o.data.id}.mp4`);
    assert.ok(fake.objects.get(`videos/${o.data.id}.mp4`).body.equals(buf), 'vidéo assemblée à l’identique');
    // Finalisation répétée (réponse perdue) : sans dommage
    assert.equal((await c.post(`/api/videos/${o.data.id}/complete`, {})).status, 200);
    // Rien dans la base
    assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM video_chunks WHERE video_id = ?', o.data.id)).n, 0);
    const row = await srv.ctx.db.get('SELECT storage, upload_id, complete, size FROM videos WHERE id = ?', o.data.id);
    assert.deepEqual({ ...row }, { storage: 'r2', upload_id: null, complete: 1, size: buf.length });
    assert.equal(await V.r2Used(srv.ctx), buf.length);
    assert.equal(await V.storageUsed(srv.ctx), 0);

    const post = await c.post('/api/posts', { videoId: o.data.id, body: 'Depuis R2 #test' });
    assert.equal(post.status, 201);
    assert.equal(post.data.post.video.url, `/media/r/${o.data.id}.mp4`);
    const feed = await c.get(`/api/posts/${post.data.post.id}`);
    assert.equal(feed.data.post.video.url, `/media/r/${o.data.id}.mp4`);

    // Lecture : renvoi vers une adresse R2 signée (la même pour tous pendant sa fenêtre)
    const play = await fetch(`${srv.base}/media/r/${o.data.id}.mp4`, { redirect: 'manual' });
    assert.equal(play.status, 302);
    assert.match(play.headers.get('cache-control'), /^public, max-age=3600$/);
    const loc = play.headers.get('location');
    assert.ok(loc.startsWith(`https://${fake.host}/aurum-videos/videos/${o.data.id}.mp4?`), loc);
    const ranged = await fake.fetch(loc, { headers: { range: 'bytes=100-199' } });
    assert.equal(ranged.status, 206);
    assert.ok(Buffer.from(await ranged.arrayBuffer()).equals(buf.subarray(100, 200)));
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}.mp4`, { redirect: 'manual' })).headers.get('location'), loc);
    // Ancienne adresse (/media/v) : même renvoi
    assert.equal((await fetch(`${srv.base}/media/v/${o.data.id}.mp4`, { redirect: 'manual' })).headers.get('location'), loc);
    // Pour sw.js : adresse, taille et type
    const info = await (await fetch(`${srv.base}/media/r/${o.data.id}.json`)).json();
    assert.equal(info.url, loc);
    assert.equal(info.size, buf.length);
    assert.equal(info.type, 'video/mp4');
    assert.ok(info.exp - Date.now() > 5 * 3600e3);
    // Morceau de 1 Mo par le serveur (téléphone sans lecture directe) : lu dans R2, gardé par le CDN
    const chunk = await fetch(`${srv.base}/media/r/${o.data.id}/9.bin`);
    assert.equal(chunk.status, 200);
    assert.equal(chunk.headers.get('x-video-size'), String(buf.length));
    assert.match(chunk.headers.get('cache-control'), /public, max-age=\d+, immutable/);
    assert.ok(Buffer.from(await chunk.arrayBuffer()).equals(buf.subarray(9 * MB, 10 * MB)));
    const lastIdx = Math.floor((buf.length - 1) / MB);
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}/${lastIdx}.bin`)).headers.get('content-length'), String(buf.length - lastIdx * MB));
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}/${lastIdx + 1}.bin`)).status, 404);

    // Opérations comptées (création, parties, liste, assemblage ; lectures du serveur)
    const ops = await V.r2Ops(srv.ctx);
    assert.ok(ops.a >= 7, JSON.stringify(ops));
    assert.ok(ops.b >= 2, JSON.stringify(ops));
    const overview = await admin.get('/api/admin/overview');
    assert.equal(overview.data.storage.r2.videos, 1);
    assert.equal(overview.data.storage.r2.usedBytes, buf.length);
    assert.equal(overview.data.storage.r2.maxBytes, 9.5e9);
    assert.equal(overview.data.storage.r2.ready, true);
    assert.equal(overview.data.storage.r2.bucket, 'aurum-videos');

    // Publication supprimée : la vidéo quitte R2 (corbeille, confirmée par R2)
    assert.equal((await c.del(`/api/posts/${post.data.post.id}`)).status, 200);
    await V.flushTrash(srv.ctx);
    assert.equal(fake.objects.has(`videos/${o.data.id}.mp4`), false);
    assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM r2_trash')).n, 0);
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}.mp4`, { redirect: 'manual' })).status, 404);
  });
});

test('R2 : fichier qui n’est pas une vidéo, envoi abandonné, corbeille qui réessaie', async () => {
  await withR2(async (srv, fake) => {
    await signup(srv.base);
    const c = await signup(srv.base);
    // Pas une vidéo : refusée à la fin, et effacée de R2
    const bad = Buffer.alloc(3 * MB, 1);
    const o = await open(c, bad);
    assert.equal((await sendPart(fake, o.data.urls[0], bad, 0)).status, 200);
    const done = await c.post(`/api/videos/${o.data.id}/complete`, {});
    assert.equal(done.status, 400);
    assert.match(done.data.error, /pas une vidéo/);
    await V.flushTrash(srv.ctx);
    assert.equal(fake.objects.size, 0);
    assert.equal(await srv.ctx.db.get('SELECT id FROM videos WHERE id = ?', o.data.id), undefined);

    // Envoi abandonné depuis plus de 6 h : abandonné chez R2 aussi (les parties ne prennent plus de place)
    const buf = mp4(MB);
    const o2 = await open(c, buf);
    assert.equal((await sendPart(fake, o2.data.urls[0], buf, 0)).status, 200);
    // Ouvert depuis 31 min, sans morceau dans la base : pas effacé (les parties sont chez R2)
    await srv.ctx.db.run('UPDATE videos SET created_at = ? WHERE id = ?', Date.now() - 31 * 60e3, o2.data.id);
    await V.cleanup(srv.ctx);
    assert.ok(await srv.ctx.db.get('SELECT id FROM videos WHERE id = ?', o2.data.id));
    assert.equal(fake.uploads.size, 1);
    await srv.ctx.db.run('UPDATE videos SET created_at = ? WHERE id = ?', Date.now() - 7 * 3600e3, o2.data.id);
    fake.down = true; // R2 injoignable : la corbeille garde la demande
    await V.cleanup(srv.ctx);
    assert.equal(await srv.ctx.db.get('SELECT id FROM videos WHERE id = ?', o2.data.id), undefined);
    const waiting = await srv.ctx.db.all('SELECT key, upload_id, tries FROM r2_trash');
    assert.equal(waiting.length, 2);
    assert.ok(waiting.every((t) => t.tries === 1));
    fake.down = false;
    await srv.ctx.db.run('UPDATE r2_trash SET next_at = 0');
    await V.flushTrash(srv.ctx);
    assert.equal(fake.uploads.size, 0);
    assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM r2_trash')).n, 0);
    // Annulation par l'auteur
    const o3 = await open(c, buf);
    assert.equal((await c.del(`/api/videos/${o3.data.id}`)).status, 200);
    await V.flushTrash(srv.ctx);
    assert.equal(fake.uploads.size, 0);
  });
});

test('R2 : vidéos des messages privés, servies aux seules personnes de la conversation', async () => {
  await withR2(async (srv, fake) => {
    await signup(srv.base);
    const lea = await signup(srv.base);
    const tom = await signup(srv.base);
    const eve = await signup(srv.base);
    await lea.post(`/api/users/${tom.user.username}/follow`);
    await tom.post(`/api/users/${lea.user.username}/follow`);
    const buf = mp4(MB + 7);
    const o = await open(lea, buf);
    assert.equal((await sendPart(fake, o.data.urls[0], buf, 0)).status, 200);
    assert.equal((await lea.post(`/api/videos/${o.data.id}/complete`, {})).status, 200);
    const sent = await lea.post(`/api/conversations/${tom.user.username}`, { videoId: o.data.id });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    const url = sent.data.message.video.url;
    assert.equal(url, `/media/dm/${o.data.id}.mp4`);
    const get = (who) => fetch(`${srv.base}${url}`, { headers: { cookie: who.cookie }, redirect: 'manual' });
    const mine = await get(tom);
    assert.equal(mine.status, 302);
    assert.equal(mine.headers.get('cache-control'), 'private, max-age=600');
    assert.equal(mine.headers.get('cdn-cache-control'), 'no-store');
    const loc = mine.headers.get('location');
    const exp = Number(new URL(loc).searchParams.get('X-Amz-Expires'));
    assert.equal(exp, 7200, 'adresse courte, propre à la demande');
    assert.ok(Buffer.from(await (await fake.fetch(loc)).arrayBuffer()).equals(buf));
    assert.equal((await get(lea)).status, 302);
    assert.equal((await get(eve)).status, 404);
    assert.equal((await fetch(`${srv.base}${url}`, { redirect: 'manual' })).status, 404);
    // Jamais par l'adresse publique
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}.mp4`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}.json`)).status, 404);
    assert.equal((await fetch(`${srv.base}/media/r/${o.data.id}/0.bin`)).status, 404);
  });
});

test('R2 : plafonds, panne et repli dans la base ; déplacement des vidéos existantes', async () => {
  const fake = fakeR2();
  await withR2(async (srv) => {
    const admin = await signup(srv.base);
    const c = await signup(srv.base);
    // Vidéos déjà dans la base (envoyées avant R2, ou sans envoi direct)
    const old = await publishVideo(srv.base, c, 'Ancienne #test');
    assert.match(old.video.url, /^\/media\/v\//);
    const big = mp4(PART + 5 * MB); // 13 Mo : deux parties
    const o = await open(c, big, { direct: false });
    assert.equal(o.data.direct, undefined);
    for (let i = 0; i < o.data.chunks; i++) {
      const r = await fetch(`${srv.base}/api/videos/${o.data.id}/chunks/${i}`, { method: 'PUT', headers: { 'x-vibz': '1', cookie: c.cookie }, body: big.subarray(i * MB, (i + 1) * MB) });
      assert.equal(r.status, 200);
    }
    assert.equal((await c.post(`/api/videos/${o.data.id}/complete`, {})).status, 200);
    const bigPost = await c.post('/api/posts', { videoId: o.data.id, body: 'Grande #test' });
    assert.equal(bigPost.status, 201);

    // R2 plein (plafond) : la vidéo suivante va dans la base
    srv.ctx.r2.maxBytes = 2 * MB;
    const full = await open(c, mp4(3 * MB));
    assert.equal(full.status, 201);
    assert.equal(full.data.direct, undefined);
    await c.del(`/api/videos/${full.data.id}`);
    srv.ctx.r2.maxBytes = 9.5e9;

    // Écritures du mois au plafond : de même
    await srv.ctx.db.run("INSERT INTO settings (key, value) VALUES (?, '900000')", `r2:a:${new Date().toISOString().slice(0, 7)}`);
    assert.equal((await open(c, mp4(MB))).data.direct, undefined);
    await srv.ctx.db.run("DELETE FROM settings WHERE key LIKE 'r2:a:%'");
    for (const v of await srv.ctx.db.all('SELECT id FROM videos WHERE complete = 0')) await c.del(`/api/videos/${v.id}`);

    // R2 en panne : envoi dans la base, et pause de 5 min après 3 échecs
    fake.down = true;
    for (let i = 0; i < 3; i++) {
      const r = await open(c, mp4(MB));
      assert.equal(r.status, 201);
      assert.equal(r.data.direct, undefined);
      await c.del(`/api/videos/${r.data.id}`);
    }
    assert.equal(srv.ctx.r2.ready(), false);
    const status = (await admin.get('/api/admin/overview')).data.storage.r2;
    assert.equal(status.ready, false);
    assert.match(status.lastError, /R2 0 NETWORK/);
    assert.equal((await admin.post('/api/admin/videos/move-to-r2')).status, 503);
    fake.down = false;
    srv.ctx.r2.status(); // (l'état reste consultable)

    // Déplacement des vidéos de la base vers R2 (R2 de nouveau joignable)
    const r2 = srv.ctx.r2;
    const ready = r2.ready;
    r2.ready = () => true;
    try {
      assert.equal((await c.post('/api/admin/videos/move-to-r2')).status, 403);
      const before = (await admin.get('/api/admin/overview')).data.storage.r2.inDatabase;
      assert.equal(before.videos, 2);
      // Un premier appel très court : la grande vidéo avance d'une partie, puis reprend
      const step = await V.moveToR2(srv.ctx, { budgetMs: 0 });
      assert.equal(step.moved, 0);
      let res;
      for (let i = 0; i < 10; i++) {
        res = await admin.post('/api/admin/videos/move-to-r2');
        assert.equal(res.status, 200, JSON.stringify(res.data));
        if (!res.data.left) break;
      }
      assert.equal(res.data.left, 0);
      assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM video_chunks')).n, 0, 'la base est libérée');
      assert.ok(fake.objects.get(`videos/${o.data.id}.mp4`).body.equals(big));
      assert.equal(fake.uploads.size, 0);
      // Adresses à jour dans le fil ; les anciennes adresses fonctionnent encore
      assert.equal((await c.get(`/api/posts/${bigPost.data.post.id}`)).data.post.video.url, `/media/r/${o.data.id}.mp4`);
      const legacy = await fetch(`${srv.base}/media/v/${o.data.id}/12.bin`);
      assert.equal(legacy.status, 200);
      assert.ok(Buffer.from(await legacy.arrayBuffer()).equals(big.subarray(12 * MB)));
      assert.equal((await fetch(`${srv.base}/media/v/${o.data.id}.mp4`, { redirect: 'manual' })).status, 302);
      assert.equal(await V.storageUsed(srv.ctx), 0);
      const after = (await admin.get('/api/admin/overview')).data.storage.r2;
      assert.equal(after.videos, 2);
      assert.equal(after.inDatabase.videos, 0);
    } finally {
      r2.ready = ready;
    }
  }, { fake });
});

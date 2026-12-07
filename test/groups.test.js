'use strict';
// Groupes (comme sur WhatsApp) et groupe « Tout le monde » 🗺️ : création, droits des admins,
// messages et lecture, nouveaux venus, photos et vidéos réservées aux membres, sourdine,
// notifications, blocage, signalement, partage, compte supprimé.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signup, fakeMp4 } = require('./helpers');
const { isPage } = require('../src/pages');

let srv;
let base;
let admin;
const pushes = [];
before(async () => {
  srv = await startServer({ realtime: 'poll' }, { pushSender: async (sub, body) => pushes.push({ endpoint: sub.endpoint, ...JSON.parse(body) }) });
  base = srv.base;
  admin = await signup(base, 'gr_admin'); // le premier compte devient administrateur
});
after(async () => srv.close());

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 3)]);
async function uploadPhoto(c) {
  const fd = new FormData();
  fd.append('image', new Blob([JPEG], { type: 'image/jpeg' }), 'photo.jpg');
  const r = await c.post('/api/media', fd);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.url;
}
async function uploadVideo(c) {
  const buf = fakeMp4(3000);
  const fd = new FormData();
  fd.append('mime', 'video/mp4');
  fd.append('size', String(buf.length));
  fd.append('duration', '6');
  fd.append('width', '720');
  fd.append('height', '1280');
  const open = await c.post('/api/videos', fd);
  assert.equal(open.status, 201, JSON.stringify(open.data));
  const put = await fetch(`${base}/api/videos/${open.data.id}/chunks/0`, { method: 'PUT', headers: { 'x-vibz': '1', cookie: c.cookie, 'content-type': 'application/octet-stream' }, body: buf });
  assert.ok(put.ok, await put.text());
  assert.equal((await c.post(`/api/videos/${open.data.id}/complete`, {})).status, 200);
  return open.data.id;
}
const raw = (url, c) => fetch(base + url, { headers: c ? { cookie: c.cookie } : {} });
const subscribe = (c, name) => c.post('/api/push/subscribe', { endpoint: `https://push.exemple.fr/${name}`, keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } });
const pushesTo = (name) => pushes.filter((p) => p.endpoint.endsWith(`/${name}`));
async function createGroup(owner, usernames, extra = {}) {
  const r = await owner.post('/api/groups', { name: 'Les copains', emoji: '🎉', usernames, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.group;
}
const groupsOf = async (c) => (await c.get('/api/conversations')).data.groups;

test('créer un groupe : nom, émoji, membres, admin, évènements, liste des conversations', async () => {
  const ana = await signup(base, 'gr_ana', { displayName: 'Ana Lopez' });
  const ben = await signup(base, 'gr_ben', { displayName: 'Ben' });
  const cleo = await signup(base, 'gr_cleo', { displayName: 'Cléo' });
  assert.equal((await ana.post('/api/groups', { name: '', usernames: ['gr_ben'] })).status, 400, 'nom requis');
  assert.equal((await ana.post('/api/groups', { name: 'Vide', usernames: [] })).status, 400, 'au moins une personne');
  assert.equal((await ana.post('/api/groups', { name: 'Icône', emoji: 'abc', usernames: ['gr_ben'] })).status, 400, 'l’icône est un émoji');
  assert.equal((await ana.post('/api/groups', { name: 'Personne', usernames: ['inconnu_xyz'] })).status, 400);

  const g = await createGroup(ana, ['gr_ben', '@gr_cleo', 'inconnu_xyz']);
  assert.equal(g.name, 'Les copains');
  assert.equal(g.emoji, '🎉');
  assert.equal(g.memberCount, 3);
  assert.equal(g.me.role, 'admin');
  assert.equal(g.me.admin, true);
  assert.deepEqual(g.members.map((m) => [m.username, m.role]), [['gr_ana', 'admin'], ['gr_ben', 'member'], ['gr_cleo', 'member']]);

  // Chez Ben : le groupe dans ses conversations, après « Tout le monde » ; l'évènement le concerne
  const list = await groupsOf(ben);
  assert.equal(list[0].everyone, true, '« Tout le monde » en premier');
  const mine = list.find((x) => x.id === g.id);
  assert.equal(mine.name, 'Les copains');
  assert.equal(mine.role, 'member');
  assert.equal(mine.unread, 0, 'les évènements ne comptent pas comme non lus');
  assert.equal(mine.lastMessage.event, 'Ana Lopez a ajouté Cléo et toi');
  const thread = await ben.get(`/api/groups/${g.id}`);
  assert.equal(thread.status, 200, JSON.stringify(thread.data));
  assert.deepEqual(thread.data.messages.map((m) => m.event?.text), ['Ana Lopez a créé le groupe « Les copains »', 'Ana Lopez a ajouté Cléo et toi']);
  const own = await ana.get(`/api/groups/${g.id}`);
  assert.deepEqual(own.data.messages.map((m) => m.event?.text), ['Tu as créé le groupe « Les copains »', 'Tu as ajouté Ben et Cléo']);
  // Hors du groupe : rien
  const eve = await signup(base, 'gr_eve');
  assert.equal((await eve.get(`/api/groups/${g.id}`)).status, 404);
  assert.equal((await eve.post(`/api/groups/${g.id}`, { body: 'coucou' })).status, 404);
  assert.ok(!(await groupsOf(eve)).some((x) => x.id === g.id));
  // Page de l'application
  assert.ok(isPage(`/messages/groupe/${g.id}`));
  assert.equal((await raw(`/messages/groupe/${g.id}`)).status, 200);
});

test('messages : envoi, non lus, « Vu par tous », réponse, réactions, retrait', async () => {
  const ana = await signup(base, 'gm_ana', { displayName: 'Ana' });
  const ben = await signup(base, 'gm_ben', { displayName: 'Ben' });
  const cleo = await signup(base, 'gm_cleo', { displayName: 'Cléo' });
  const g = await createGroup(ana, ['gm_ben', 'gm_cleo']);
  const sent = await ana.post(`/api/groups/${g.id}`, { body: 'Ce soir 20 h ?' });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const m1 = sent.data.message;
  assert.equal(m1.sender.username, 'gm_ana');
  assert.equal(m1.body, 'Ce soir 20 h ?');
  assert.equal((await ana.post(`/api/groups/${g.id}`, {})).status, 400, 'message vide');

  // Ben : 1 non lu (compteur des messages aussi), puis lu à l'ouverture
  let c = (await ben.get('/api/counters')).data;
  assert.equal(c.messages, 1);
  assert.equal((await groupsOf(ben)).find((x) => x.id === g.id).unread, 1);
  assert.equal((await groupsOf(ben)).find((x) => x.id === g.id).lastMessage.sender, 'Ana');
  // Lecture d'avance (peek) : rien n'est marqué comme lu
  await ben.get(`/api/groups/${g.id}?peek=1`);
  assert.equal((await ben.get('/api/counters')).data.messages, 1);
  let t = await ben.get(`/api/groups/${g.id}`);
  assert.ok(t.data.unreadFrom < m1.id, 'séparateur « non lus » avant le message');
  assert.equal((await ben.get('/api/counters')).data.messages, 0);
  // « Vu par tous » : pas tant que Cléo n'a pas lu
  t = await ana.get(`/api/groups/${g.id}`);
  assert.ok(t.data.seenUpTo < m1.id);
  await cleo.post(`/api/groups/${g.id}/read`);
  t = await ana.get(`/api/groups/${g.id}`);
  assert.ok(t.data.seenUpTo >= m1.id, 'vu par tous');

  // Réponse citée, réactions (une par personne), relecture des changements
  const r = await ben.post(`/api/groups/${g.id}`, { body: 'Ok pour moi', replyTo: m1.id });
  assert.equal(r.data.message.replyTo.id, m1.id);
  assert.equal(r.data.message.replyTo.senderName, 'Ana');
  assert.equal(r.data.message.replyTo.body, 'Ce soir 20 h ?');
  const since = t.data.now;
  await new Promise((ok) => setTimeout(ok, 5));
  let x = await cleo.post(`/api/groups/${g.id}/messages/${m1.id}/react`, { emoji: '🔥' });
  assert.equal(x.status, 200, JSON.stringify(x.data));
  assert.deepEqual(x.data.message.reactions, [{ userId: cleo.user.id, emoji: '🔥', name: 'Cléo' }]);
  assert.equal((await cleo.post(`/api/groups/${g.id}/messages/${m1.id}/react`, { emoji: '💩' })).status, 400);
  x = await ana.get(`/api/groups/${g.id}?after=${r.data.message.id}&since=${since}`);
  assert.equal(x.data.messages.length, 0);
  assert.equal(x.data.changed[0].id, m1.id);
  x = await cleo.del(`/api/groups/${g.id}/messages/${m1.id}/react`);
  assert.deepEqual(x.data.message.reactions, []);

  // Retrait : le sien seulement (sauf admin) ; l'admin retire celui de Ben
  assert.equal((await cleo.del(`/api/groups/${g.id}/messages/${m1.id}`)).status, 403);
  x = await ben.del(`/api/groups/${g.id}/messages/${m1.id}`);
  assert.equal(x.status, 403);
  x = await ana.del(`/api/groups/${g.id}/messages/${r.data.message.id}`);
  assert.equal(x.status, 200);
  assert.equal(x.data.message.deleted, true);
  assert.equal(x.data.message.deletedBy, 'admin');
  x = await ana.del(`/api/groups/${g.id}/messages/${m1.id}`);
  assert.equal(x.data.message.deletedBy, null, 'retiré par son autrice');
  assert.equal(x.data.message.body, '');
  // Les évènements ne se retirent pas et ne reçoivent pas de réaction
  const ev = (await ana.get(`/api/groups/${g.id}`)).data.messages[0];
  assert.ok(ev.event);
  assert.equal((await ana.post(`/api/groups/${g.id}/messages/${ev.id}/react`, { emoji: '❤️' })).status, 404);
});

test('droits : seuls les admins ajoutent, retirent, renomment ; nouveaux venus ; départs', async () => {
  const ana = await signup(base, 'gd_ana', { displayName: 'Ana' });
  const ben = await signup(base, 'gd_ben', { displayName: 'Ben' });
  const cleo = await signup(base, 'gd_cleo', { displayName: 'Cléo' });
  const dan = await signup(base, 'gd_dan', { displayName: 'Dan' });
  const g = await createGroup(ana, ['gd_ben', 'gd_cleo']);
  const before = (await ana.post(`/api/groups/${g.id}`, { body: 'Avant Dan' })).data.message;

  assert.equal((await ben.post(`/api/groups/${g.id}/members`, { usernames: ['gd_dan'] })).status, 403);
  assert.equal((await ben.patch(`/api/groups/${g.id}`, { name: 'Pirates' })).status, 403);
  assert.equal((await ben.del(`/api/groups/${g.id}/members/${cleo.user.id}`)).status, 403);
  assert.equal((await ben.post(`/api/groups/${g.id}/admins/${cleo.user.id}`)).status, 403);

  // Ana ajoute Dan : il ne voit que ce qui arrive après lui
  const add = await ana.post(`/api/groups/${g.id}/members`, { usernames: ['gd_dan', 'gd_ben'] });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.deepEqual(add.data.added.map((u) => u.username), ['gd_dan']);
  assert.equal(add.data.group.memberCount, 4);
  const seen = (await dan.get(`/api/groups/${g.id}`)).data.messages;
  assert.ok(!seen.some((m) => m.id === before.id), 'messages d’avant son arrivée : invisibles');
  assert.deepEqual(seen.map((m) => m.event?.text), ['Ana t’a ajouté au groupe']);
  assert.equal((await dan.post(`/api/groups/${g.id}`, { body: 'Salut !', replyTo: before.id })).status, 400, 'pas de réponse à un message d’avant');

  // Nom et icône : évènements
  let r = await ana.patch(`/api/groups/${g.id}`, { name: 'Pirates', emoji: '🏴‍☠️' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.group.name, 'Pirates');
  assert.equal(r.data.group.emoji, '🏴‍☠️');
  const evs = (await ben.get(`/api/groups/${g.id}`)).data.messages.filter((m) => m.event).map((m) => m.event.text);
  assert.ok(evs.includes('Ana a renommé le groupe « Pirates »'));
  assert.ok(evs.includes('Ana a changé l’icône du groupe : 🏴‍☠️'));

  // Admin nommé, membre retiré
  r = await ana.post(`/api/groups/${g.id}/admins/${ben.user.id}`, { admin: true });
  assert.equal(r.data.group.members.find((m) => m.username === 'gd_ben').role, 'admin');
  r = await ben.del(`/api/groups/${g.id}/members/${cleo.user.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await cleo.get(`/api/groups/${g.id}`)).status, 404);
  assert.ok(!(await groupsOf(cleo)).some((x) => x.id === g.id));
  assert.equal((await ben.del(`/api/groups/${g.id}/members/${ben.user.id}`)).status, 400, 'pour partir : quitter');

  // Les admins partent : le plus ancien membre restant devient admin ; le dernier parti, plus de groupe
  assert.equal((await ana.post(`/api/groups/${g.id}/leave`)).status, 200);
  assert.equal((await ben.post(`/api/groups/${g.id}/leave`)).status, 200);
  const info = (await dan.get(`/api/groups/${g.id}`)).data;
  assert.equal(info.group.me.role, 'admin', 'Dan, seul restant, devient admin');
  assert.ok(info.messages.some((m) => m.event?.text === 'Tu es maintenant admin du groupe'));
  assert.ok(info.messages.some((m) => m.event?.text === 'Ben a quitté le groupe'));
  assert.equal((await dan.post(`/api/groups/${g.id}/leave`)).status, 200);
  assert.equal((await dan.get(`/api/groups/${g.id}`)).status, 404);
  assert.equal(await srv.ctx.db.get('SELECT 1 FROM chat_groups WHERE id = ?', g.id), undefined, 'groupe vide effacé');
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE group_id = ?', g.id)).n, 0);
});

test('ajout refusé : messages fermés, amis seulement, blocage', async () => {
  const ana = await signup(base, 'ga_ana');
  const shy = await signup(base, 'ga_shy');
  const pal = await signup(base, 'ga_pal');
  const foe = await signup(base, 'ga_foe');
  await shy.patch('/api/me/settings', { dmPolicy: 'none' });
  await pal.patch('/api/me/settings', { dmPolicy: 'friends' });
  await foe.post('/api/users/ga_ana/block');
  const r = await ana.post('/api/groups', { name: 'Test', usernames: ['ga_shy', 'ga_pal', 'ga_foe'] });
  assert.equal(r.status, 400, 'personne ne peut être ajouté');
  const ok = await ana.post('/api/groups', { name: 'Test', usernames: ['ga_shy', 'ga_pal', 'gr_admin'] });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.skipped.map((s) => s.username).sort(), ['ga_pal', 'ga_shy']);
  // Amis (abonnements réciproques) : ajout possible
  await ana.post('/api/users/ga_pal/follow');
  await pal.post('/api/users/ga_ana/follow');
  const add = await ana.post(`/api/groups/${ok.data.group.id}/members`, { usernames: ['ga_pal'] });
  assert.deepEqual(add.data.added.map((u) => u.username), ['ga_pal']);
});

test('blocage : les messages d’un compte bloqué sont cachés dans le groupe', async () => {
  const ana = await signup(base, 'gb_ana');
  const ben = await signup(base, 'gb_ben');
  const cleo = await signup(base, 'gb_cleo');
  const g = await createGroup(ana, ['gb_ben', 'gb_cleo']);
  await ben.post(`/api/groups/${g.id}`, { body: 'Message de Ben' });
  await cleo.post('/api/users/gb_ben/block');
  const t = (await cleo.get(`/api/groups/${g.id}`)).data.messages;
  assert.ok(!t.some((m) => m.body === 'Message de Ben'));
  assert.ok((await ana.get(`/api/groups/${g.id}`)).data.messages.some((m) => m.body === 'Message de Ben'));
  assert.equal((await cleo.get('/api/counters')).data.messages, 0, 'pas compté comme non lu');
});

test('photos et vidéos : réservées aux membres, jamais publiques', async () => {
  const ana = await signup(base, 'gp_ana');
  const ben = await signup(base, 'gp_ben');
  const eve = await signup(base, 'gp_eve');
  const g = await createGroup(ana, ['gp_ben']);
  const url = await uploadPhoto(ana);
  const sent = await ana.post(`/api/groups/${g.id}`, { image: url, ratio: 0.75 });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const img = sent.data.message.image;
  assert.match(img.url, /^\/media\/dm\/g\/\d+\.jpg$/);
  assert.equal(img.ratio, 0.75);
  assert.equal((await raw(img.url, ben)).status, 200, 'membre');
  assert.equal((await raw(img.url, eve)).status, 404, 'hors du groupe');
  assert.equal((await raw(img.url)).status, 404, 'sans compte');
  assert.equal((await raw(url)).status, 404, 'adresse publique fermée');
  // Une photo d'un autre compte : refusée
  const other = await uploadPhoto(eve);
  assert.equal((await ana.post(`/api/groups/${g.id}`, { image: other })).status, 400);

  const vid = await uploadVideo(ana);
  const v = await ana.post(`/api/groups/${g.id}`, { videoId: vid });
  assert.equal(v.status, 201, JSON.stringify(v.data));
  assert.equal(v.data.message.video.url, `/media/dm/${vid}.mp4`);
  assert.equal((await raw(`/media/dm/${vid}.mp4`, ben)).status, 200);
  assert.equal((await raw(`/media/dm/${vid}.mp4`, eve)).status, 404);
  assert.equal((await raw(`/media/v/${vid}.mp4`)).status, 404, 'jamais servie publiquement');
  // Déjà utilisée : ni annulée ni réutilisée
  await ana.del(`/api/videos/${vid}`);
  assert.ok(await srv.ctx.db.get('SELECT 1 FROM videos WHERE id = ?', vid));
  assert.equal((await ana.post('/api/conversations/gp_ben', { videoId: vid })).status, 400);
});

test('« Tout le monde » : chaque compte, en sourdine, impossible à quitter, texte seulement', async () => {
  const zoe = await signup(base, 'ge_zoe', { displayName: 'Zoé' });
  const yan = await signup(base, 'ge_yan', { displayName: 'Yan' });
  const all = (await groupsOf(zoe)).find((x) => x.everyone);
  // Première visite : sa place est créée, tout ce qui précède est déjà lu
  assert.equal((await groupsOf(yan)).find((x) => x.everyone).unread, 0);
  assert.ok(all, 'le groupe est là dès l’inscription');
  assert.equal(all.name, 'Tout le monde');
  assert.equal(all.emoji, '🗺️');
  assert.equal(all.muted, true, 'en sourdine au départ');
  assert.ok(all.memberCount >= 2);
  const id = all.id;
  // Un seul groupe « Tout le monde »
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM chat_groups WHERE everyone = 1')).n, 1);

  const m = await zoe.post(`/api/groups/${id}`, { body: 'Bonjour tout le monde !' });
  assert.equal(m.status, 201, JSON.stringify(m.data));
  // Yan : visible, non lu dans le groupe, mais pas dans le compteur (sourdine)
  const yanAll = (await groupsOf(yan)).find((x) => x.everyone);
  assert.equal(yanAll.unread, 1);
  assert.equal((await yan.get('/api/counters')).data.messages, 0);
  // Sourdine levée : il compte
  assert.equal((await yan.post(`/api/groups/${id}/mute`, { muted: false })).data.muted, false);
  assert.equal((await yan.get('/api/counters')).data.messages, 1);
  await yan.get(`/api/groups/${id}`);
  assert.equal((await yan.get('/api/counters')).data.messages, 0);

  const thread = (await yan.get(`/api/groups/${id}`)).data;
  assert.equal(thread.group.everyone, true);
  assert.equal(thread.group.members, undefined, 'pas de liste de membres');
  assert.equal(thread.seenUpTo, null, 'pas de « Vu par tous »');
  assert.equal((await yan.post(`/api/groups/${id}/leave`)).status, 400);
  assert.equal((await yan.patch(`/api/groups/${id}`, { name: 'À moi' })).status, 403);
  assert.equal((await yan.post(`/api/groups/${id}/members`, { usernames: ['ge_zoe'] })).status, 403);
  assert.equal((await yan.del(`/api/groups/${id}/members/${zoe.user.id}`)).status, 403);
  assert.equal((await yan.del(`/api/groups/${id}/messages/${m.data.message.id}`)).status, 403);
  const photo = await uploadPhoto(yan);
  const refused = await yan.post(`/api/groups/${id}`, { image: photo });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, 'NO_MEDIA');

  // L'administration : retire un message, exclut un compte, le réintègre
  const del = await admin.del(`/api/groups/${id}/messages/${m.data.message.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.message.deletedBy, 'admin');
  assert.equal((await admin.del(`/api/groups/${id}/members/${yan.user.id}`)).status, 200);
  const out = await yan.get(`/api/groups/${id}`);
  assert.equal(out.status, 403);
  assert.equal(out.data.code, 'GROUP_EXCLUDED');
  assert.ok(!(await groupsOf(yan)).some((x) => x.everyone), 'plus dans sa liste');
  assert.equal((await yan.post(`/api/groups/${id}`, { body: 'Re' })).status, 403);
  assert.equal((await admin.post(`/api/groups/${id}/members`, { usernames: ['ge_yan'] })).data.added[0], 'ge_yan');
  assert.equal((await yan.get(`/api/groups/${id}`)).status, 200);
});

test('notifications : membres sans sourdine, titre du groupe, regroupées ; ajout prévenu', async () => {
  const ana = await signup(base, 'gn_ana', { displayName: 'Ana Lopez' });
  const ben = await signup(base, 'gn_ben', { displayName: 'Ben' });
  const cleo = await signup(base, 'gn_cleo', { displayName: 'Cléo' });
  await subscribe(ben, 'gn_ben');
  await subscribe(cleo, 'gn_cleo');
  const g = await createGroup(ana, ['gn_ben', 'gn_cleo']);
  const added = pushesTo('gn_ben').at(-1);
  assert.equal(added.title, '🎉 Les copains');
  assert.equal(added.body, 'Ana Lopez t’a ajouté au groupe');
  assert.equal(added.url, `/messages/groupe/${g.id}`);

  await cleo.post(`/api/groups/${g.id}/mute`, { muted: true });
  const before = pushesTo('gn_cleo').length;
  await ana.post(`/api/groups/${g.id}`, { body: 'On part à 8 h' });
  const p = pushesTo('gn_ben').at(-1);
  assert.equal(p.title, '🎉 Les copains');
  assert.equal(p.body, 'Ana : On part à 8 h');
  assert.equal(p.tag, `grp-${g.id}`);
  assert.equal(p.kind, 'group');
  assert.equal(p.count, 1, 'pastille de l’icône');
  assert.equal(pushesTo('gn_cleo').length, before, 'sourdine : rien');
  // Réglage « Messages » coupé : rien non plus
  await ben.patch('/api/me/settings', { notify: { messages: false } });
  const n = pushesTo('gn_ben').length;
  await ana.post(`/api/groups/${g.id}`, { body: 'Encore' });
  assert.equal(pushesTo('gn_ben').length, n);
  // Bannière dans l'application (relecture régulière) : repère g
  const top = (await cleo.get('/api/counters?n=&m=&g=')).data.fresh.top.g;
  await cleo.post(`/api/groups/${g.id}/mute`, { muted: false });
  await ana.post(`/api/groups/${g.id}`, { body: 'Dernier appel' });
  const fresh = (await cleo.get(`/api/counters?n=0&m=0&g=${top}`)).data.fresh;
  assert.equal(fresh.gmessage.body, 'Dernier appel');
  assert.equal(fresh.gmessage.group.id, g.id);
  assert.equal(fresh.gmessage.from.username, 'gn_ana');
});

test('« écrit… » dans un groupe (relecture régulière)', async () => {
  const ana = await signup(base, 'gt_ana', { displayName: 'Ana' });
  const ben = await signup(base, 'gt_ben', { displayName: 'Ben Martin' });
  const g = await createGroup(ana, ['gt_ben']);
  await ben.post(`/api/groups/${g.id}/typing`);
  assert.deepEqual((await ana.get(`/api/groups/${g.id}`)).data.typing, [{ id: ben.user.id, name: 'Ben' }]);
  assert.deepEqual((await ben.get(`/api/groups/${g.id}`)).data.typing, [], 'pas soi-même');
});

test('signalement d’un message de groupe : par un membre, vu et retiré par l’administration', async () => {
  const ana = await signup(base, 'gs_ana');
  const ben = await signup(base, 'gs_ben');
  const eve = await signup(base, 'gs_eve');
  const g = await createGroup(ana, ['gs_ben']);
  const m = (await ana.post(`/api/groups/${g.id}`, { body: 'Message limite' })).data.message;
  assert.equal((await eve.post('/api/reports', { type: 'groupmsg', id: m.id, reason: 'harassment' })).status, 404, 'hors du groupe');
  assert.equal((await ana.post('/api/reports', { type: 'groupmsg', id: m.id, reason: 'harassment' })).status, 404, 'pas le sien');
  assert.equal((await ben.post('/api/reports', { type: 'groupmsg', id: m.id, reason: 'harassment' })).status, 201);
  const reports = (await admin.get('/api/admin/reports')).data.reports;
  const rep = reports.find((x) => x.type === 'groupmsg' && x.target?.id === m.id);
  assert.ok(rep, JSON.stringify(reports));
  assert.equal(rep.target.group, '🎉 Les copains');
  assert.equal((await admin.post(`/api/admin/reports/${rep.id}/resolve`, { action: 'remove' })).status, 200);
  const t = (await ben.get(`/api/groups/${g.id}`)).data.messages.find((x) => x.id === m.id);
  assert.equal(t.deleted, true);
  assert.equal(t.deletedBy, 'admin');
});

test('partage d’une publication dans un groupe ; groupes proposés au partage', async () => {
  const ana = await signup(base, 'gx_ana');
  const ben = await signup(base, 'gx_ben');
  const g = await createGroup(ana, ['gx_ben']);
  const made = await ana.post('/api/posts', { body: 'Une publication texte à partager', bg: 'ocean', privacy: 'public' });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const { post } = made.data;
  const targets = (await ana.get('/api/share/targets')).data;
  assert.ok(targets.groups.some((x) => x.id === g.id));
  assert.ok(targets.groups.at(-1).everyone, '« Tout le monde » en dernier');
  const r = await ana.post('/api/share/dm', { postId: post.id, groupIds: [g.id], body: 'Regardez !' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.groups, [g.id]);
  const last = (await ben.get(`/api/groups/${g.id}`)).data.messages.at(-1);
  assert.equal(last.post.id, post.id);
  assert.equal(last.body, 'Regardez !');
});

test('compte supprimé : ses messages disparaissent, un autre membre devient admin', async () => {
  const ana = await signup(base, 'gz_ana', { displayName: 'Ana' });
  const ben = await signup(base, 'gz_ben', { displayName: 'Ben' });
  const g = await createGroup(ana, ['gz_ben']);
  const url = await uploadPhoto(ana);
  await ana.post(`/api/groups/${g.id}`, { image: url });
  await ana.post(`/api/groups/${g.id}`, { body: 'Je pars bientôt' });
  await ben.post(`/api/groups/${g.id}`, { body: 'Dommage' });
  const exp = await ana.get('/api/me/export');
  assert.ok(exp.data.groups.some((x) => x.name === 'Les copains'));
  assert.ok(exp.data.groupMessages.some((x) => x.body === 'Je pars bientôt'));
  assert.equal((await ana.del('/api/me', { password: 'motdepasse1' })).status, 200);
  const t = (await ben.get(`/api/groups/${g.id}`)).data;
  assert.ok(!t.messages.some((m) => m.body === 'Je pars bientôt'));
  assert.ok(t.messages.some((m) => m.body === 'Dommage'));
  assert.equal(t.group.me.role, 'admin');
  assert.equal(t.group.memberCount, 1);
  const id = url.split('/').pop().split('.')[0];
  assert.equal(await srv.ctx.db.get('SELECT 1 FROM media WHERE id = ?', id), undefined, 'photo effacée');
});

'use strict';
// Invitations : des pièces pour offrir des cadeaux en LIVE quand l'ami invité crée son compte.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { startServer, client, signup, nextPhone } = require('./helpers');

let srv;
let base;
before(async () => {
  srv = await startServer({ invite: { coins: 20, perDay: 3, max: 4 } });
  base = srv.base;
});
after(async () => srv.close());

const wallet = async (c) => (await c.get('/api/wallet')).data;
const row = (id) => srv.ctx.db.get('SELECT coins, bonus_coins, diamonds FROM users WHERE id = ?', id);

test('réglages par défaut : 20 pièces, 5 amis par jour, 50 au total', () => {
  assert.deepEqual(config.invite, { coins: 20, perDay: 5, max: 50 });
});

test('un ami crée son compte avec mon lien : je gagne des pièces et je suis prévenu', async () => {
  const host = await signup(base, 'invite_hote');
  assert.deepEqual((await client(base).get('/api/session')).data.config.inviteReward, { coins: 20, perDay: 3, max: 4 });
  assert.equal((await wallet(host)).coins, 0);
  const friend = await signup(base, 'invite_ami', { ref: 'invite_hote' });
  const w = await wallet(host);
  assert.equal(w.coins, 20);
  assert.equal(w.history[0].kind, 'invite_bonus');
  assert.equal(w.history[0].other.username, 'invite_ami');
  assert.equal((await wallet(friend)).coins, 0);
  const note = (await host.get('/api/notifications')).data.notifications.find((n) => n.type === 'invite_joined');
  assert.equal(note.body, '20');
  const mine = (await host.get('/api/me/invites')).data;
  assert.deepEqual([mine.count, mine.rewarded, mine.earned], [1, 1, 20]);
  // Sans lien, ou avec un nom inconnu : rien
  await signup(base, 'invite_seul');
  await signup(base, 'invite_inconnu', { ref: 'personne_ici' });
  assert.equal((await wallet(host)).coins, 20);
});

test('un même numéro ne rapporte qu’une fois, même après suppression du compte', async () => {
  const a = await signup(base, 'num_a');
  const b = await signup(base, 'num_b');
  const phone = nextPhone();
  const first = await signup(base, 'num_ami', { ref: 'num_a', phone });
  assert.equal((await first.del('/api/me', { password: 'motdepasse1' })).status, 200);
  const again = await signup(base, 'num_ami2', { ref: 'num_a', phone });
  await again.del('/api/me', { password: 'motdepasse1' });
  await signup(base, 'num_ami3', { ref: 'num_b', phone: phone.replace(/^0/, '+33') });
  assert.equal((await wallet(a)).coins, 20);
  assert.equal((await wallet(b)).coins, 0);
  // L'invitant parti : la trace du numéro reste, sans lien avec lui
  await a.del('/api/me', { password: 'motdepasse1' });
  const left = await srv.ctx.db.get('SELECT COUNT(*) AS n FROM invite_rewards WHERE inviter_id = ?', a.user.id);
  assert.equal(left.n, 0);
});

test('plafonds : par 24 h et au total, même quand les inscriptions arrivent ensemble', async () => {
  const host = await signup(base, 'plafond');
  await Promise.all([1, 2, 3, 4, 5, 6].map((i) => signup(base, `plafond_${i}`, { ref: 'plafond' })));
  assert.equal((await wallet(host)).coins, 60);
  await srv.ctx.db.run('UPDATE invite_rewards SET created_at = created_at - ? WHERE inviter_id = ?', 25 * 3600e3, host.user.id);
  await signup(base, 'plafond_7', { ref: 'plafond' });
  await signup(base, 'plafond_8', { ref: 'plafond' });
  assert.equal((await wallet(host)).coins, 80);
});

test('les pièces gagnées s’offrent en LIVE ; leur part est notée à côté des pièces achetées', async () => {
  const star = await signup(base, 'vedette');
  const fan = await signup(base, 'fan');
  await signup(base, 'fan_ami', { ref: 'fan' });
  const live = (await star.post('/api/live', { title: 'direct' })).data.live;
  assert.equal((await fan.post(`/api/live/${live.id}/gift`, { gift: 'cafe' })).status, 200);
  assert.deepEqual({ ...(await row(fan.user.id)) }, { coins: 10, bonus_coins: 10, diamonds: 0 });
  assert.equal((await fan.post(`/api/live/${live.id}/gift`, { gift: 'donut' })).status, 402);
  assert.equal((await fan.post('/api/wallet/checkout', { pack: 'p100', waiver: true })).status, 200);
  const sent = await fan.post(`/api/live/${live.id}/gift`, { gift: 'donut' });
  assert.equal(sent.data.coins, 80);
  assert.deepEqual({ ...(await row(fan.user.id)) }, { coins: 80, bonus_coins: 0, diamonds: 0 });
  assert.equal((await row(star.user.id)).diamonds, 40);
  const shares = await srv.ctx.db.all("SELECT diamonds, bonus FROM wallet_tx WHERE user_id = ? AND kind = 'gift_received' ORDER BY id", star.user.id);
  assert.deepEqual(shares.map((s) => [s.diamonds, s.bonus]), [[10, 10], [30, 10]]);
});

test('récompense désactivée (INVITE_REWARD_COINS=0) : l’invitation marche toujours, sans pièces', async () => {
  const off = await startServer({ invite: { coins: 0, perDay: 5, max: 50 } });
  try {
    const host = await signup(off.base, 'sans_prime');
    await signup(off.base, 'sans_prime_ami', { ref: 'sans_prime' });
    assert.equal((await wallet(host)).coins, 0);
    assert.equal((await host.get('/api/me/invites')).data.count, 1);
    assert.equal((await host.get('/api/session')).data.config.inviteReward, null);
  } finally {
    await off.close();
  }
});

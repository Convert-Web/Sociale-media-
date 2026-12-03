'use strict';
// Flammes 🔥 des messages privés : un jeu à deux, calculé à partir des messages (heure de Paris).
//
//   • chaque jour où vous vous écrivez tous les deux ............................... +1
//   • une vidéo chacun dans la journée (flamme boostée) : la journée compte double ... +2
//   • réponse éclair : répondre en vidéo à une vidéo en moins d'une heure ........... +1
//   • un jour oublié : le lendemain, une vidéo chacun rallume la flamme (une fois par
//     semaine) ; sinon, elle s'éteint
//   • paliers : 🔥 Flamme (2), 💥 Brasier (10), ☄️ Comète (30), 💎 Diamant (60), 👑 Légende (100)
//
// Pour chaque paire (table flames, une ligne par personne) : le record, le palier déjà fêté (les
// félicitations ne s'affichent qu'une fois), le rallumage déjà fêté et le dernier rappel envoyé.

const PARIS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayOf = (ms) => PARIS_DAY.format(new Date(ms)); // « 2026-12-02 »
const PARIS_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });
const parisHour = (ms) => Number(PARIS_HOUR.format(new Date(ms))); // 0 à 23
const shift = (d, n) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};

// Même liste dans l'application (public/js/views/inbox.js)
const LEVELS = [
  { key: 'flamme', emoji: '🔥', name: 'Flamme', min: 2 },
  { key: 'brasier', emoji: '💥', name: 'Brasier', min: 10 },
  { key: 'comete', emoji: '☄️', name: 'Comète', min: 30 },
  { key: 'diamant', emoji: '💎', name: 'Diamant', min: 60 },
  { key: 'legende', emoji: '👑', name: 'Légende', min: 100 },
];
const WINDOW_DAYS = 200; // jours d'historique lus (au-delà, la flamme est affichée « 200 jours et plus »)
const QUICK_MS = 3600e3; // réponse éclair : moins d'une heure
const REVIVE_GAP = 7; // un rallumage par semaine au plus
const REMIND_MIN = 3; // rappel du soir à partir de 3 flammes

function levelOf(points) {
  let idx = 0;
  for (let i = 0; i < LEVELS.length; i++) if (points >= LEVELS[i].min) idx = i + 1;
  return idx; // 0 : pas de flamme
}
const levelInfo = (idx) => (idx ? { index: idx, ...LEVELS[idx - 1] } : null);
function nextInfo(points) {
  const n = LEVELS.find((l) => l.min > points);
  return n ? { emoji: n.emoji, name: n.name, min: n.min, left: n.min - points } : null;
}

// Une journée de la paire : qui a écrit, et à quels instants chacun a envoyé une vidéo
const blank = () => ({ me: false, them: false, vme: [], vthem: [] });
const isDone = (e) => Boolean(e?.me && e?.them);
const isBoosted = (e) => Boolean(e?.vme.length && e?.vthem.length);
const isQuick = (e) => isBoosted(e) && e.vme.some((a) => e.vthem.some((b) => Math.abs(a - b) <= QUICK_MS));
const pointsOf = (e) => (!isDone(e) ? 0 : !isBoosted(e) ? 1 : isQuick(e) ? 3 : 2);

// La flamme qui se termine le jour `from`, en remontant le temps. Un jour manqué est pardonné
// (rallumage) si le lendemain était un jour de vidéos des deux côtés, la veille un jour écrit, et
// s'il n'y a pas eu d'autre rallumage dans la semaine.
function walk(m, from) {
  const r = { points: 0, days: 0, boosts: 0, quicks: 0, revives: 0, start: null, revived: [], recentRevive: null, capped: false };
  let d = from;
  let lastRevive = null;
  let walked = 0;
  for (; walked < WINDOW_DAYS; walked++) {
    const e = m.get(d);
    if (isDone(e)) {
      const p = pointsOf(e);
      r.points += p;
      r.days += 1;
      if (p >= 2) r.boosts += 1;
      if (p === 3) r.quicks += 1;
      r.start = d;
    } else {
      const ok = r.start && isBoosted(m.get(shift(d, 1))) && isDone(m.get(shift(d, -1))) && (lastRevive === null || walked - lastRevive >= REVIVE_GAP);
      if (!ok) break;
      r.revives += 1;
      r.revived.push(d);
      if (r.recentRevive === null) r.recentRevive = walked;
      lastRevive = walked;
    }
    d = shift(d, -1);
  }
  r.capped = walked >= WINDOW_DAYS;
  return r;
}

// État de la flamme entre `userId` et chacun des comptes `otherIds`
async function flamesFor(ctx, userId, otherIds, now = Date.now()) {
  const out = new Map();
  const ids = [...new Set(otherIds.filter(Boolean))];
  if (!ids.length) return out;
  const marks = ids.map(() => '?').join(',');
  const rows = await ctx.db.all(
    `SELECT sender_id, recipient_id, created_at, video_id FROM messages
     WHERE created_at > ? AND ((sender_id = ? AND recipient_id IN (${marks})) OR (recipient_id = ? AND sender_id IN (${marks})))`,
    now - (WINDOW_DAYS + 3) * 86400e3, userId, ...ids, userId, ...ids,
  );
  const pairs = new Map(); // autre compte → jour → journée
  for (const r of rows) {
    const other = r.sender_id === userId ? r.recipient_id : r.sender_id;
    let m = pairs.get(other);
    if (!m) pairs.set(other, (m = new Map()));
    const d = dayOf(r.created_at);
    let e = m.get(d);
    if (!e) m.set(d, (e = blank()));
    if (r.sender_id === userId) {
      e.me = true;
      if (r.video_id) e.vme.push(r.created_at);
    } else {
      e.them = true;
      if (r.video_id) e.vthem.push(r.created_at);
    }
  }
  const today = dayOf(now);
  const yesterday = shift(today, -1);
  for (const [other, m] of pairs) {
    const t = m.get(today) || blank();
    const cur = walk(m, isDone(t) ? today : yesterday);
    const alive = cur.points >= 2;
    // Flamme éteinte hier (jour manqué), encore rallumable aujourd'hui par une vidéo chacun
    let gone = null;
    if (!isDone(m.get(yesterday)) && !cur.revived.includes(yesterday)) {
      const old = walk(m, shift(today, -2));
      const allowed = old.recentRevive === null || old.recentRevive + 1 >= REVIVE_GAP;
      if (old.points >= 2 && allowed && !isBoosted(t)) gone = { flames: old.points, level: levelInfo(levelOf(old.points)) };
    }
    // Réponse éclair encore possible : une vidéo reçue il y a moins d'une heure, pas encore de réponse en vidéo
    let quickUntil = null;
    if (!isQuick(t) && t.vthem.length) {
      const last = Math.max(...t.vthem);
      if (now - last < QUICK_MS && !t.vme.some((a) => a > last)) quickUntil = last + QUICK_MS;
    }
    if (!alive && !gone && !t.vme.length && !t.vthem.length) continue;
    out.set(other, {
      flames: alive ? cur.points : 0,
      days: alive ? cur.days : 0,
      boosts: alive ? cur.boosts : 0,
      quicks: alive ? cur.quicks : 0,
      revives: alive ? cur.revives : 0,
      level: alive ? levelInfo(levelOf(cur.points)) : null,
      next: alive ? nextInfo(cur.points) : null,
      todayPoints: pointsOf(t),
      boosted: isBoosted(t),
      quick: isQuick(t),
      quickUntil,
      atRisk: alive && !isDone(t),
      mine: t.me,
      theirs: t.them,
      videoMine: t.vme.length > 0,
      videoThem: t.vthem.length > 0,
      revivedToday: alive && cur.revived.includes(yesterday),
      gone,
      // Début de la flamme (sert à fêter chaque palier une seule fois) ; très longue : « 200 jours et plus »
      start: alive ? (cur.capped ? 'max' : cur.start) : null,
      capped: alive && cur.capped,
    });
  }
  await withRecords(ctx, userId, out, now);
  return out;
}

// Record de la paire : le plus haut nombre de flammes atteint ensemble (et la flamme qui l'a fait)
async function withRecords(ctx, userId, map, now) {
  if (!map.size) return;
  const ids = [...map.keys()];
  const rows = await ctx.db.all(`SELECT other_id, best, best_start FROM flames WHERE user_id = ? AND other_id IN (${ids.map(() => '?').join(',')})`, userId, ...ids);
  const stored = new Map(rows.map((r) => [r.other_id, r]));
  for (const [other, st] of map) {
    const prev = stored.get(other) || { best: 0, best_start: null };
    st.prevBest = prev.best;
    st.prevBestStart = prev.best_start;
    st.best = Math.max(prev.best, st.flames);
    // Record battu par une autre flamme que celle qui l'avait fait : à fêter chez les deux (une fois)
    const beaten = prev.best >= 5 && st.flames > prev.best && prev.best_start && prev.best_start !== st.start;
    if (st.flames > prev.best) await saveBest(ctx, userId, other, st.flames, now, st.start, beaten);
  }
}
async function saveBest(ctx, a, b, value, at, start, beaten) {
  for (const [u, o] of [[a, b], [b, a]]) {
    await ctx.db.run(
      `INSERT INTO flames (user_id, other_id, best, best_at, best_start, record_new) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, other_id) DO UPDATE SET
         best_at = CASE WHEN excluded.best > best THEN excluded.best_at ELSE best_at END,
         best_start = CASE WHEN excluded.best > best THEN excluded.best_start ELSE best_start END,
         record_new = CASE WHEN excluded.best > best AND excluded.record_new = 1 THEN 1 ELSE record_new END,
         best = MAX(best, excluded.best)`,
      u, o, value, at, start, beaten ? 1 : 0,
    );
  }
}

// Félicitations à montrer à cette personne (une seule fois chacune) : flamme allumée, nouveau
// palier, flamme rallumée, nouveau record (une nouvelle flamme qui dépasse l'ancienne)
async function celebrate(ctx, userId, otherId, st, now = Date.now()) {
  if (!st) return null;
  const row = (await ctx.db.get('SELECT seen_level, seen_start, seen_revive, record_new FROM flames WHERE user_id = ? AND other_id = ?', userId, otherId)) || {};
  const today = dayOf(now);
  const seen = st.start && row.seen_start === st.start ? row.seen_level || 0 : 0;
  // Palier franchi pour de bon : déjà vu un palier plus bas de cette flamme, ou franchi dans la
  // journée (au plus 3 flammes par jour). Une flamme déjà bien partie, vue pour la première fois,
  // n'est pas fêtée comme « allumée ».
  const fresh = st.level && (seen > 0 || st.flames - st.level.min < 3);
  let out = null;
  if (st.level && st.level.index > seen && fresh) out = { kind: st.level.index === 1 ? 'lit' : 'level', level: st.level, flames: st.flames };
  else if (st.revivedToday && row.seen_revive !== today) out = { kind: 'revive', level: st.level, flames: st.flames };
  // Nouveau record (noté au moment où il a été battu, même vu d'abord dans la liste des conversations)
  if (row.record_new && st.level) {
    if (out) out.record = true;
    else out = { kind: 'record', level: st.level, flames: st.flames, record: true };
    await ctx.db.run('UPDATE flames SET record_new = 0 WHERE user_id = ? AND other_id = ?', userId, otherId);
  }
  if (st.level && (st.level.index > seen || row.seen_start !== st.start || st.revivedToday)) {
    await ctx.db.run(
      `INSERT INTO flames (user_id, other_id, seen_level, seen_start, seen_revive) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, other_id) DO UPDATE SET seen_level = excluded.seen_level, seen_start = excluded.seen_start,
         seen_revive = COALESCE(excluded.seen_revive, seen_revive)`,
      userId, otherId, Math.max(seen, st.level.index), st.start, st.revivedToday ? today : null,
    );
  }
  return out;
}

// Rappel du soir (tâche planifiée de 19 h) : la flamme s'éteint à minuit si quelqu'un n'a pas
// encore écrit ; ou elle s'est éteinte hier et peut encore être rallumée. Une fois par jour au plus.
async function reminders(ctx, now = Date.now()) {
  const { prefs, isBlocked } = require('./social');
  const { sendPush } = require('./push');
  const today = dayOf(now);
  const rows = await ctx.db.all('SELECT DISTINCT sender_id AS a, recipient_id AS b FROM messages WHERE created_at > ?', now - 3 * 86400e3);
  const pairs = new Map();
  for (const r of rows) pairs.set(`${Math.min(r.a, r.b)}:${Math.max(r.a, r.b)}`, [Math.min(r.a, r.b), Math.max(r.a, r.b)]);
  let sent = 0;
  for (const [lo, hi] of pairs.values()) {
    const st = (await flamesFor(ctx, lo, [hi], now)).get(hi);
    if (!st) continue;
    const targets = [];
    if (st.atRisk && st.flames >= REMIND_MIN) {
      if (!st.mine) targets.push([lo, hi, 'risk', st]);
      if (!st.theirs) targets.push([hi, lo, 'risk', st]);
    } else if (st.gone && st.gone.flames >= REMIND_MIN) {
      targets.push([lo, hi, 'gone', st.gone], [hi, lo, 'gone', st.gone]);
    }
    for (const [u, o, kind, f] of targets) {
      const [user, other] = await Promise.all([
        ctx.db.get('SELECT id, notify_prefs, banned_at FROM users WHERE id = ?', u),
        ctx.db.get('SELECT id, username, display_name, banned_at FROM users WHERE id = ?', o),
      ]);
      if (!user || !other || user.banned_at || other.banned_at || prefs(user).messages === false) continue;
      if (await isBlocked(ctx, u, o)) continue;
      const done = await ctx.db.get('SELECT reminded FROM flames WHERE user_id = ? AND other_id = ?', u, o);
      if (done?.reminded === today) continue;
      const label = `${f.level.emoji} ${f.flames}`;
      await sendPush(ctx, u, kind === 'risk'
        ? { title: `⏳ Ta flamme ${label} s’éteint ce soir`, body: `Écris à ${other.display_name} avant minuit pour la garder.`, url: `/messages/${other.username}`, tag: `flame-${o}`, kind: 'flame' }
        : { title: `🕯️ Ta flamme ${label} s’est éteinte`, body: `Rallumez-la avant minuit, ${other.display_name} et toi : envoyez-vous chacun une vidéo.`, url: `/messages/${other.username}`, tag: `flame-${o}`, kind: 'flame' });
      await ctx.db.run(
        'INSERT INTO flames (user_id, other_id, reminded) VALUES (?, ?, ?) ON CONFLICT(user_id, other_id) DO UPDATE SET reminded = excluded.reminded',
        u, o, today,
      );
      sent += 1;
    }
  }
  return sent;
}

module.exports = { LEVELS, QUICK_MS, REVIVE_GAP, dayOf, parisHour, levelOf, flamesFor, celebrate, reminders };

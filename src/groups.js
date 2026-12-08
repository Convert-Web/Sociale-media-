'use strict';
// Groupes de discussion, comme sur WhatsApp : un nom et un émoji, jusqu'à 256 membres, des admins
// (ils ajoutent, retirent, renomment, nomment d'autres admins), des messages avec réponses,
// réactions, photos, vidéos et publications partagées, « Vu par tous », « écrit… », sourdine.
// Les nouveaux venus voient les messages arrivés après eux. Un admin qui part : le plus ancien
// membre le devient ; le dernier qui part : le groupe est effacé.
// Le groupe « Tout le monde » 🗺️ : chaque compte s'y trouve d'office (en sourdine au départ, rien
// de non lu), on ne peut pas le quitter, il accepte le texte et les publications partagées, et
// l'administration d'AURUM le modère (messages retirés, comptes exclus).
const { authorOf, prefs, absoluteUrl, unreadTotal, pushCounters, onlineSet, flaggedLabels, isBlocked, areFriends, HIDDEN_SENDERS } = require('./social');
const { detectLang } = require('./translate');
const { sendPushMany } = require('./push');
const { HIDDEN, placeholders, postPreviews, videoInfos } = require('./chat');
const { throttle } = require('./antispam');
const { moderate, autoReport } = require('./contentFilter');
const { fail } = require('./http');
const V = require('./videos');

const MAX_MEMBERS = 256;
// Un émoji (avec teinte de peau, séquence ou drapeau) : l'icône du groupe
const ONE_EMOJI = /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?)*)$/u;
const cleanEmoji = (v) => (typeof v === 'string' && v.trim().length <= 16 && ONE_EMOJI.test(v.trim()) ? v.trim() : null);
const firstName = (name) => String(name || '').split(' ')[0] || 'Quelqu’un';
const clip = (t, n = 140) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
// Photo envoyée dans un groupe : servie à ses membres seulement (/media/dm/g/…)
const groupImageUrl = (messageId, path) => `/media/dm/g/${messageId}.${String(path).split('.').pop()}`;
// Messages visibles par un compte (alias a ; deux paramètres : son identifiant) : évènements du
// groupe, et messages des comptes qui ne lui sont pas cachés (blocage, compte suspendu)
const SHOWN = (a) => `(${a}.sender_id IS NULL OR ${a}.sender_id NOT IN ${HIDDEN_SENDERS})`;
const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Membres
// ---------------------------------------------------------------------------
const everyoneIds = new WeakMap();
async function everyoneId(ctx) {
  if (everyoneIds.has(ctx.db)) return everyoneIds.get(ctx.db);
  const row = await ctx.db.get('SELECT id FROM chat_groups WHERE everyone = 1');
  if (row) everyoneIds.set(ctx.db, row.id);
  return row?.id || null;
}

// Place dans le groupe « Tout le monde », créée à la première visite : en sourdine, tout est déjà lu
async function joinEveryone(ctx, groupId, userId) {
  await ctx.db.run(
    `INSERT INTO chat_members (group_id, user_id, role, joined_at, since_id, read_id, muted)
     VALUES (?, ?, 'member', ?, 0, (SELECT COALESCE(MAX(id), 0) FROM chat_messages WHERE group_id = ?), 1)
     ON CONFLICT(group_id, user_id) DO NOTHING`,
    groupId, userId, Date.now(), groupId,
  );
  return ctx.db.get('SELECT * FROM chat_members WHERE group_id = ? AND user_id = ?', groupId, userId);
}

// Le groupe et la place de ce compte dedans. null : groupe introuvable ; member null : il n'en fait
// pas partie (excluded : exclu du groupe « Tout le monde » par l'administration)
async function place(ctx, groupId, user) {
  const group = await ctx.db.get('SELECT * FROM chat_groups WHERE id = ?', groupId);
  if (!group) return null;
  let member = await ctx.db.get('SELECT * FROM chat_members WHERE group_id = ? AND user_id = ?', group.id, user.id);
  if (!member && group.everyone) member = await joinEveryone(ctx, group.id, user.id);
  if (member?.role === 'out') return { group, member: null, excluded: true };
  return { group, member: member || null, excluded: false };
}

// Admin du groupe : rôle « admin » ; pour le groupe « Tout le monde », l'administration d'AURUM
const isAdmin = (group, member, user) => (group.everyone ? Boolean(user.is_admin) : member?.role === 'admin');

// Comptes cachés à ce compte (bloqués dans un sens ou dans l'autre)
async function hiddenSet(ctx, userId) {
  const rows = await ctx.db.all('SELECT blocked_id AS id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?', userId, userId);
  return new Set(rows.map((r) => r.id));
}

// Peut-on ajouter ce compte à un groupe ? Mêmes règles que pour lui écrire (« Qui peut t'envoyer
// des messages ») : jamais en cas de blocage ; toujours s'il nous a déjà écrit
async function addRefusal(ctx, me, other) {
  if (await isBlocked(ctx, me.id, other.id)) return 'Tu ne peux pas ajouter ce compte.';
  const replied = await ctx.db.get('SELECT 1 FROM messages WHERE sender_id = ? AND recipient_id = ? LIMIT 1', other.id, me.id);
  if (replied) return null;
  if (other.dm_policy === 'none') return 'Ce compte ne reçoit pas de messages.';
  if (other.dm_policy === 'friends' && !(await areFriends(ctx, me.id, other.id))) return 'Ce compte ne peut être ajouté que par ses amis.';
  return null;
}

// Comptes à ajouter (noms @) : ceux qui peuvent l'être, et les autres avec la raison
async function candidates(ctx, me, usernames, already = new Set()) {
  const users = [];
  const skipped = [];
  for (const name of usernames) {
    const u = await ctx.db.get('SELECT * FROM users WHERE username = ? AND banned_at IS NULL AND is_bot = 0', name);
    if (!u) {
      skipped.push({ username: name, reason: 'Compte introuvable.' });
      continue;
    }
    if (u.id === me.id || already.has(u.id) || users.some((x) => x.id === u.id)) continue;
    const refused = await addRefusal(ctx, me, u);
    if (refused) skipped.push({ username: u.username, reason: refused });
    else users.push(u);
  }
  return { users, skipped };
}

// Noms @ envoyés par l'application (sans doublon, 50 au plus)
const usernameList = (value) => (Array.isArray(value)
  ? [...new Set(value.filter((x) => typeof x === 'string').map((x) => x.trim().replace(/^@/, '')).filter(Boolean))].slice(0, 50)
  : []);

// ---------------------------------------------------------------------------
// Évènements du groupe (création, arrivées, départs, nom, icône, admins)
// ---------------------------------------------------------------------------
async function addEvent(db, groupId, ev, now = Date.now()) {
  const { lastInsertRowid } = await db.run(
    "INSERT INTO chat_messages (group_id, sender_id, body, event, created_at) VALUES (?, NULL, '', ?, ?)",
    groupId, JSON.stringify(ev), now,
  );
  return lastInsertRowid;
}

// La phrase d'un évènement, pour ce compte : « Tu as ajouté Léa et Tom », « Léa t’a ajouté au groupe »
function eventText(ev, viewerId, nameOf) {
  const me = ev.by && ev.by === viewerId;
  const by = nameOf(ev.by);
  const users = Array.isArray(ev.users) ? ev.users : [];
  const list = () => {
    const names = users.filter((id) => id !== viewerId).map(nameOf);
    if (users.includes(viewerId)) names.push('toi');
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} et ${names[names.length - 1]}` : names[0] || '';
  };
  switch (ev.t) {
    case 'created':
      return me ? `Tu as créé le groupe « ${ev.name} »` : `${by} a créé le groupe « ${ev.name} »`;
    case 'added':
      if (me) return `Tu as ajouté ${list()}`;
      return users.length === 1 && users[0] === viewerId ? `${by} t’a ajouté au groupe` : `${by} a ajouté ${list()}`;
    case 'removed':
      return me ? `Tu as retiré ${list()}` : `${by} a retiré ${list()}`;
    case 'left':
      return me ? 'Tu as quitté le groupe' : `${by} a quitté le groupe`;
    case 'renamed':
      return me ? `Tu as renommé le groupe « ${ev.name} »` : `${by} a renommé le groupe « ${ev.name} »`;
    case 'emoji':
      return me ? `Tu as changé l’icône du groupe : ${ev.emoji}` : `${by} a changé l’icône du groupe : ${ev.emoji}`;
    case 'admin':
      return users[0] === viewerId ? 'Tu es maintenant admin du groupe' : `${nameOf(users[0])} est maintenant admin du groupe`;
    case 'unadmin':
      return users[0] === viewerId ? 'Tu n’es plus admin du groupe' : `${nameOf(users[0])} n’est plus admin du groupe`;
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// Messages prêts pour l'application
// ---------------------------------------------------------------------------
async function people(ctx, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  const map = new Map();
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const rows = await ctx.db.all(`SELECT id AS user_id, username, display_name, avatar, verified_at FROM users WHERE id IN (${placeholders(part)})`, ...part);
    for (const u of rows) map.set(u.user_id, authorOf(u));
  }
  return map;
}

const kindOf = (q) => (q.deleted_at ? 'deleted' : q.video_id ? 'video' : q.image ? 'photo' : q.post_id && !q.body ? 'post' : 'text');

// neutral : copie envoyée aux autres membres (temps réel) : un message cité masqué le reste
async function hydrate(ctx, rows, viewer, { neutral = false } = {}) {
  if (!rows.length) return [];
  const viewerId = neutral ? 0 : viewer.id;
  const events = new Map(rows.filter((m) => m.event).map((m) => [m.id, parse(m.event)]));
  const qids = [...new Set(rows.map((m) => m.reply_to).filter(Boolean))];
  const qrows = qids.length ? await ctx.db.all(`SELECT id, sender_id, body, flagged, post_id, video_id, image, deleted_at FROM chat_messages WHERE id IN (${placeholders(qids)})`, ...qids) : [];
  const ids = rows.map((m) => m.id);
  const reacts = await ctx.db.all(`SELECT message_id, user_id, emoji FROM chat_reactions WHERE message_id IN (${placeholders(ids)}) ORDER BY created_at`, ...ids);
  const who = await people(ctx, [
    ...rows.map((m) => m.sender_id),
    ...[...events.values()].flatMap((ev) => [ev?.by, ...(Array.isArray(ev?.users) ? ev.users : [])]),
    ...qrows.map((q) => q.sender_id),
    ...reacts.map((x) => x.user_id),
  ]);
  const nameOf = (id) => who.get(id)?.displayName || 'Quelqu’un';
  const quotes = new Map(qrows.map((q) => [q.id, {
    id: q.id,
    senderId: q.sender_id,
    senderName: firstName(nameOf(q.sender_id)),
    kind: kindOf(q),
    body: q.deleted_at ? '' : q.flagged && q.sender_id !== viewerId ? HIDDEN : String(q.body || '').slice(0, 160),
  }]));
  const reactions = new Map();
  for (const x of reacts) {
    if (!reactions.has(x.message_id)) reactions.set(x.message_id, []);
    reactions.get(x.message_id).push({ userId: x.user_id, emoji: x.emoji, name: firstName(nameOf(x.user_id)) });
  }
  const posts = await postPreviews(ctx, rows, viewer);
  const videos = await videoInfos(ctx, rows);
  return rows.map((m) => {
    if (m.event) {
      const ev = events.get(m.id);
      return { id: m.id, groupId: m.group_id, senderId: null, sender: null, event: { type: ev?.t || 'info', text: ev ? eventText(ev, viewerId, nameOf) : '' }, body: '', createdAt: m.created_at, deleted: false, reactions: [] };
    }
    const gone = Boolean(m.deleted_at);
    return {
      id: m.id,
      groupId: m.group_id,
      senderId: m.sender_id,
      sender: who.get(m.sender_id) || { id: m.sender_id, username: null, displayName: 'Compte supprimé', avatar: null, verified: false },
      event: null,
      body: gone ? '' : m.body,
      lang: gone ? null : detectLang(m.body),
      createdAt: m.created_at,
      deleted: gone,
      // Retiré par un admin du groupe (ou l'administration d'AURUM), et non par son auteur
      deletedBy: gone && m.deleted_by && m.deleted_by !== m.sender_id ? 'admin' : null,
      post: !gone && m.post_id ? posts.get(m.post_id) || { id: m.post_id, unavailable: true } : null,
      video: !gone && m.video_id ? videos.get(m.video_id) || { unavailable: true } : null,
      image: !gone && m.image ? { url: groupImageUrl(m.id, m.image), ratio: m.image_ratio || null } : null,
      replyTo: !gone && m.reply_to ? quotes.get(m.reply_to) || { id: m.reply_to, kind: 'deleted', body: '' } : null,
      reactions: gone ? [] : reactions.get(m.id) || [],
      // Filtre automatique : message masqué derrière un avertissement chez les autres
      flagged: gone ? null : flaggedLabels(m.flagged),
    };
  });
}

// ---------------------------------------------------------------------------
// Le groupe pour l'application
// ---------------------------------------------------------------------------
async function memberCount(ctx, group) {
  if (group.everyone) {
    const row = await ctx.db.get(
      `SELECT (SELECT COUNT(*) FROM users WHERE banned_at IS NULL AND is_bot = 0 AND is_demo = 0)
            - (SELECT COUNT(*) FROM chat_members gm JOIN users u ON u.id = gm.user_id
               WHERE gm.group_id = ? AND gm.role = 'out' AND u.banned_at IS NULL AND u.is_bot = 0 AND u.is_demo = 0) AS n`,
      group.id,
    );
    return Math.max(0, row.n);
  }
  const row = await ctx.db.get(
    "SELECT COUNT(*) AS n FROM chat_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? AND gm.role != 'out' AND u.banned_at IS NULL",
    group.id,
  );
  return row.n;
}

async function info(ctx, group, member, viewer, { members = false } = {}) {
  const out = {
    id: group.id,
    name: group.name,
    emoji: group.emoji,
    everyone: Boolean(group.everyone),
    memberCount: await memberCount(ctx, group),
    createdAt: group.created_at,
    updatedAt: group.updated_at || group.created_at,
    me: { role: member?.role || 'member', muted: Boolean(member?.muted), admin: isAdmin(group, member, viewer) },
  };
  if (members && !group.everyone) {
    const rows = await ctx.db.all(
      `SELECT u.id AS user_id, u.username, u.display_name, u.avatar, u.verified_at, gm.role
       FROM chat_members gm JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ? AND gm.role != 'out' AND u.banned_at IS NULL
       ORDER BY gm.role = 'admin' DESC, u.display_name COLLATE NOCASE`,
      group.id,
    );
    const hidden = await hiddenSet(ctx, viewer.id);
    const online = await onlineSet(ctx, rows.map((r) => r.user_id).filter((id) => !hidden.has(id)));
    out.members = rows.map((r) => ({ ...authorOf(r), role: r.role, online: online.has(r.user_id) }));
  }
  return out;
}

// Groupes de ce compte, pour la liste des conversations (le groupe « Tout le monde » d'abord)
async function groupList(ctx, user) {
  const eid = await everyoneId(ctx);
  if (eid && !(await ctx.db.get('SELECT 1 FROM chat_members WHERE group_id = ? AND user_id = ?', eid, user.id))) await joinEveryone(ctx, eid, user.id);
  const me = user.id;
  const rows = await ctx.db.all(
    `SELECT g.id, g.name, g.emoji, g.everyone, g.created_at, gm.role, gm.muted,
            (SELECT c.id FROM chat_messages c WHERE c.group_id = g.id AND c.id > gm.since_id AND ${SHOWN('c')} ORDER BY c.id DESC LIMIT 1) AS last_id,
            (SELECT COUNT(*) FROM chat_messages c WHERE c.group_id = g.id AND c.id > gm.read_id AND c.id > gm.since_id AND c.sender_id IS NOT NULL
               AND c.sender_id != ? AND c.deleted_at IS NULL AND c.sender_id NOT IN ${HIDDEN_SENDERS}) AS unread,
            (SELECT COUNT(*) FROM chat_members x WHERE x.group_id = g.id AND x.role != 'out') AS members
     FROM chat_members gm JOIN chat_groups g ON g.id = gm.group_id
     WHERE gm.user_id = ? AND gm.role != 'out'`,
    me, me, me, me, me, me,
  );
  const lastIds = rows.map((r) => r.last_id).filter(Boolean);
  const last = new Map();
  if (lastIds.length) {
    const msgs = await ctx.db.all(`SELECT * FROM chat_messages WHERE id IN (${placeholders(lastIds)})`, ...lastIds);
    const evs = new Map(msgs.filter((m) => m.event).map((m) => [m.id, parse(m.event)]));
    const who = await people(ctx, [...msgs.map((m) => m.sender_id), ...[...evs.values()].flatMap((ev) => [ev?.by, ...(Array.isArray(ev?.users) ? ev.users : [])])]);
    const nameOf = (id) => who.get(id)?.displayName || 'Quelqu’un';
    for (const m of msgs) {
      const ev = evs.get(m.id);
      const gone = Boolean(m.deleted_at);
      last.set(m.id, {
        id: m.id,
        createdAt: m.created_at,
        fromMe: m.sender_id === me,
        sender: m.sender_id && m.sender_id !== me ? firstName(nameOf(m.sender_id)) : null,
        event: m.event ? (ev ? eventText(ev, me, nameOf) : '') : null,
        body: gone ? '' : m.flagged && m.sender_id !== me ? HIDDEN : m.body || '',
        post: !gone && Boolean(m.post_id),
        video: !gone && Boolean(m.video_id),
        image: !gone && Boolean(m.image),
        deleted: gone,
      });
    }
  }
  const everyoneCount = rows.some((r) => r.everyone) ? await memberCount(ctx, { id: eid, everyone: 1 }) : 0;
  return rows
    .map((r) => ({
      id: r.id,
      name: r.name,
      emoji: r.emoji,
      everyone: Boolean(r.everyone),
      memberCount: r.everyone ? everyoneCount : r.members,
      role: r.role,
      muted: Boolean(r.muted),
      unread: r.unread,
      createdAt: r.created_at,
      lastMessage: (r.last_id && last.get(r.last_id)) || null,
    }))
    .sort((a, b) => b.everyone - a.everyone || (b.lastMessage?.createdAt || b.createdAt) - (a.lastMessage?.createdAt || a.createdAt));
}

// ---------------------------------------------------------------------------
// Prévenir les membres
// ---------------------------------------------------------------------------
// Membres connectés en ce moment (temps réel), avec leur sourdine. « Tout le monde » : tous les
// comptes connectés, sauf ceux qui en sont exclus. hiddenFrom : comptes cachés à ce compte exclus.
async function onlineMembers(ctx, group, hiddenFrom = null) {
  const online = ctx.hub?.onlineIds?.() || [];
  if (!online.length) return [];
  const rows = [];
  for (let i = 0; i < online.length; i += 400) {
    const part = online.slice(i, i + 400);
    rows.push(...(await ctx.db.all(`SELECT user_id, role, muted FROM chat_members WHERE group_id = ? AND user_id IN (${placeholders(part)})`, group.id, ...part)));
  }
  const byId = new Map(rows.map((r) => [r.user_id, r]));
  const hidden = hiddenFrom ? await hiddenSet(ctx, hiddenFrom) : new Set();
  const out = [];
  for (const id of online) {
    const m = byId.get(id);
    if (hidden.has(id) || m?.role === 'out' || (!m && !group.everyone)) continue;
    out.push({ id, muted: m ? Boolean(m.muted) : true });
  }
  return out;
}

// Un évènement temps réel pour chaque membre connecté (gchange : membres, nom, icône)
async function broadcast(ctx, group, event, data, { hiddenFrom = null } = {}) {
  for (const m of await onlineMembers(ctx, group, hiddenFrom)) ctx.hub.send(m.id, event, { groupId: group.id, ...data });
}

const groupTitle = (group) => `${group.emoji} ${group.name}`;

// Nouveau message : temps réel (messages, compteurs) et notification du téléphone pour les membres
// qui n'ont pas mis le groupe en sourdine et acceptent les notifications de messages
async function deliver(ctx, group, row, sender, message) {
  const head = { id: group.id, name: group.name, emoji: group.emoji, everyone: Boolean(group.everyone) };
  const from = authorOf({ ...sender, user_id: sender.id });
  const online = await onlineMembers(ctx, group, sender.id);
  for (const m of online) {
    const echo = m.id === sender.id;
    ctx.hub.send(m.id, 'gmessage', { message, group: head, from, muted: m.muted, echo: echo || undefined });
  }
  // Compteurs des membres concernés : calculés 8 par 8 (un grand groupe ne retarde pas l'envoi)
  const counted = online.filter((m) => m.id !== sender.id && !m.muted);
  for (let i = 0; i < counted.length; i += 8) await Promise.all(counted.slice(i, i + 8).map((m) => pushCounters(ctx, m.id)));
  const targets = await ctx.db.all(
    `SELECT u.id, u.notify_prefs FROM chat_members gm JOIN users u ON u.id = gm.user_id
     WHERE gm.group_id = ? AND gm.role != 'out' AND gm.muted = 0 AND u.id != ? AND u.banned_at IS NULL AND u.is_bot = 0
       AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)`,
    group.id, sender.id, sender.id, sender.id,
  );
  const ids = targets.filter((u) => prefs(u).messages !== false).map((u) => u.id);
  if (!ids.length) return;
  const name = firstName(sender.display_name);
  const body = row.flagged
    ? `${name} : Message masqué`
    : row.body
      ? `${name} : ${clip(row.body)}`
      : row.video_id
        ? `${name} : 🎥 Vidéo`
        : row.image
          ? `${name} : 📷 Photo`
          : `${name} a partagé une publication`;
  // Les messages d'un même groupe se regroupent (« 3 nouveaux messages », voir sw.js)
  const payload = { title: groupTitle(group), body, icon: absoluteUrl(ctx, sender.avatar), url: `/messages/groupe/${group.id}`, tag: `grp-${group.id}`, kind: 'group', actor: sender.display_name, gid: row.id };
  await sendPushMany(ctx, ids, async (userId) => ({ ...payload, count: await unreadTotal(ctx, userId) }));
}

// Comptes ajoutés à un groupe : prévenus (temps réel, notification du téléphone)
async function announceAdded(ctx, group, by, users) {
  for (const u of users) if (ctx.hub?.isOnline(u.id)) ctx.hub.send(u.id, 'gchange', { groupId: group.id, added: true });
  const ids = users.filter((u) => prefs(u).messages !== false).map((u) => u.id);
  await sendPushMany(ctx, ids, async (userId) => ({
    title: groupTitle(group),
    body: `${by.display_name} t’a ajouté au groupe`,
    icon: absoluteUrl(ctx, by.avatar),
    url: `/messages/groupe/${group.id}`,
    tag: `grp-${group.id}`,
    kind: 'group',
    actor: by.display_name,
    count: await unreadTotal(ctx, userId),
  }));
}

// Envoi d'un message (texte, publication partagée, vidéo, photo, réponse) par un membre
async function send(ctx, user, { group }, { body = '', postId = null, videoId = null, image = null, imageRatio = null, replyTo = null }) {
  await throttle(ctx, user, 'gmessage');
  // Groupe « Tout le monde » : 30 messages par 5 minutes au plus
  if (group.everyone && ctx.config.rateLimit !== false && !user.is_admin) {
    const { n } = await ctx.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE sender_id = ? AND group_id = ? AND created_at > ?', user.id, group.id, Date.now() - 300e3);
    if (n >= 30) fail(429, 'Beaucoup de messages d’affilée dans ce groupe. Patiente quelques minutes.', 'SLOW_DOWN');
  }
  const flagged = body ? moderate(body) : null;
  const { lastInsertRowid: id } = await ctx.db.run(
    `INSERT INTO chat_messages (group_id, sender_id, body, flagged, post_id, video_id, image, image_ratio, reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    group.id, user.id, body, flagged, postId, videoId, image, imageRatio, replyTo, Date.now(),
  );
  // Son propre message est lu
  await ctx.db.run('UPDATE chat_members SET read_id = ? WHERE group_id = ? AND user_id = ? AND read_id < ?', id, group.id, user.id, id);
  await autoReport(ctx, 'groupmsg', id, flagged);
  // Photo envoyée d'abord (/api/media) : réservée ensuite aux membres du groupe
  if (image) {
    const mid = image.split('/').pop().split('.')[0];
    await ctx.db.run('UPDATE media SET owner_id = NULL, pending = 0, private = 1 WHERE id = ?', mid);
    ctx.mediaCache?.delete(mid);
  }
  const row = await ctx.db.get('SELECT * FROM chat_messages WHERE id = ?', id);
  const [message] = await hydrate(ctx, [row], user);
  const [shared] = await hydrate(ctx, [row], user, { neutral: true });
  await deliver(ctx, group, row, user, shared);
  return message;
}

// ---------------------------------------------------------------------------
// Départs, messages retirés, comptes supprimés
// ---------------------------------------------------------------------------
// Un membre s'en va (de lui-même, retiré, ou compte supprimé) : s'il était le dernier admin, le plus
// ancien membre le devient ; le dernier parti, le groupe est effacé avec ses messages. Renvoie les
// photos à effacer (les vidéos sans message sont effacées par le ménage, voir videos.js).
async function removeMember(db, group, userId, { event = null, now = Date.now() } = {}) {
  await db.run('DELETE FROM chat_members WHERE group_id = ? AND user_id = ?', group.id, userId);
  const left = await db.get("SELECT COUNT(*) AS n, COALESCE(SUM(role = 'admin'), 0) AS admins FROM chat_members WHERE group_id = ? AND role != 'out'", group.id);
  if (!left.n && !group.everyone) {
    const media = (await db.all('SELECT image FROM chat_messages WHERE group_id = ? AND image IS NOT NULL', group.id)).map((m) => m.image);
    await db.run('DELETE FROM chat_reactions WHERE message_id IN (SELECT id FROM chat_messages WHERE group_id = ?)', group.id);
    await db.run('DELETE FROM chat_messages WHERE group_id = ?', group.id);
    await db.run('DELETE FROM chat_members WHERE group_id = ?', group.id);
    await db.run('DELETE FROM chat_groups WHERE id = ?', group.id);
    return { media, deleted: true };
  }
  if (event) await addEvent(db, group.id, event, now);
  if (!group.everyone && !left.admins) {
    const next = await db.get("SELECT user_id FROM chat_members WHERE group_id = ? AND role = 'member' ORDER BY joined_at, user_id LIMIT 1", group.id);
    if (next) {
      await db.run("UPDATE chat_members SET role = 'admin' WHERE group_id = ? AND user_id = ?", group.id, next.user_id);
      await addEvent(db, group.id, { t: 'admin', by: null, users: [next.user_id] }, now);
    }
  }
  await db.run('UPDATE chat_groups SET updated_at = ? WHERE id = ?', now, group.id);
  return { media: [], deleted: false };
}

// Message retiré (par son auteur, un admin du groupe ou l'administration) : il reste « Message retiré »
async function wipeMessage(ctx, m, byId) {
  const now = Date.now();
  await ctx.db.run(
    `UPDATE chat_messages SET deleted_at = ?, deleted_by = ?, updated_at = ?, body = '', flagged = NULL, post_id = NULL, video_id = NULL,
       image = NULL, image_ratio = NULL, reply_to = NULL WHERE id = ?`,
    now, byId, now, m.id,
  );
  await ctx.db.run('DELETE FROM chat_reactions WHERE message_id = ?', m.id);
  if (m.video_id) await V.removeVideo(ctx, m.video_id);
  if (m.image) require('./uploads').deleteUpload(ctx, m.image);
}

// Compte supprimé (dans la transaction de suppression) : ses messages et réactions disparaissent, il
// quitte chacun de ses groupes. Renvoie les photos à effacer.
async function forgetMember(db, userId) {
  const media = (await db.all('SELECT image FROM chat_messages WHERE sender_id = ? AND image IS NOT NULL', userId)).map((m) => m.image);
  await db.run('DELETE FROM chat_reactions WHERE user_id = ? OR message_id IN (SELECT id FROM chat_messages WHERE sender_id = ?)', userId, userId);
  await db.run('DELETE FROM chat_messages WHERE sender_id = ?', userId);
  for (const g of await db.all('SELECT g.* FROM chat_members gm JOIN chat_groups g ON g.id = gm.group_id WHERE gm.user_id = ?', userId)) {
    const r = await removeMember(db, g, userId, { event: g.everyone ? null : { t: 'left', by: userId } });
    media.push(...r.media);
  }
  await db.run('UPDATE chat_groups SET owner_id = NULL WHERE owner_id = ?', userId);
  return media;
}

module.exports = {
  MAX_MEMBERS,
  SHOWN,
  cleanEmoji,
  firstName,
  groupImageUrl,
  everyoneId,
  place,
  isAdmin,
  hiddenSet,
  candidates,
  usernameList,
  addEvent,
  hydrate,
  memberCount,
  info,
  groupList,
  broadcast,
  onlineMembers,
  deliver,
  send,
  announceAdded,
  removeMember,
  wipeMessage,
  forgetMember,
};

// Groupes de discussion, comme sur WhatsApp : créer un groupe (nom, émoji, membres), la
// conversation (prénom des membres sur leurs bulles, « Vu par tous », « Léa écrit… », réponses,
// réactions, photos, vidéos, publications partagées) et les infos du groupe (membres, admins,
// sourdine, quitter). Le groupe « Tout le monde » 🗺️ réunit tous les comptes d'AURUM : on y écrit
// et on y partage des publications ; l'administration d'AURUM le modère.
import { api, enc, forget, preload } from '../api.js';
import { keptGroup } from '../prefetch.js';
import { store, isPolling, pushing } from '../store.js';
import { navigate } from '../router.js';
import { h, icon, avatar, groupAvatar, emptyState, dayLabel, autosize, toast, modal, debounce, verifiedMark, short, confirmDialog, copyWithToast } from '../dom.js';
import { reportDialog } from '../components/report.js';
import { openSheet, closeSheet } from '../components/sheet.js';
import { playNotifSound } from '../notify.js';
import { bubble, releaseDmVideos, REACTIONS, mediaSender, pickUser } from './messages.js';

const first = (name) => String(name || '').split(' ')[0] || 'Quelqu’un';
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
// Émojis proposés pour l'icône d'un groupe
const GROUP_EMOJIS = ['💬', '🎉', '🔥', '⚽', '🏀', '🎮', '🎵', '🎬', '📚', '🎓', '💼', '🍕', '☕', '🍻', '✈️', '🏖️', '🌍', '🏠', '❤️', '😂', '🐶', '🎨', '🚀', '🌟'];
const RULES = [
  'Tous les comptes d’AURUM sont ici. On y écrit et on y partage des publications ; les photos et les vidéos, c’est dans tes groupes et tes messages.',
  'Reste correct : l’administration retire les messages qui dérapent.',
];

// Personnes qui n'ont pas pu être ajoutées (blocage, messages fermés…)
function skippedText(skipped) {
  if (skipped.length === 1) return `@${skipped[0].username} n’a pas pu être ajouté : ${skipped[0].reason}`;
  return `${skipped.length} personnes n’ont pas pu être ajoutées (messages fermés ou blocage).`;
}

// Choisir des personnes (nouveau groupe, ajout de membres) : recherche, puces des personnes
// choisies, coche sur chaque ligne. onDone(personnes) peut renvoyer une promesse (bouton occupé).
function pickMembers({ title, action, exclude = new Set(), onDone }) {
  const chosen = new Map();
  const input = h('input', { class: 'input', type: 'search', placeholder: 'Rechercher un compte', 'aria-label': 'Rechercher un compte' });
  const chips = h('div', { class: 'gpick-chips', hidden: true });
  const list = h('div', { class: 'pick-list gpick-list' });
  const next = h('button', { type: 'button', class: 'btn btn-primary btn-block', disabled: true }, action);
  const paint = () => {
    chips.replaceChildren(...[...chosen.values()].map((u) => h('button', { type: 'button', class: 'gpick-chip', 'aria-label': `Retirer ${u.displayName}`, onclick: () => { chosen.delete(u.username); paint(); } }, avatar(u, 'xs'), h('span', null, first(u.displayName)), icon('x', 'icon-xs'))));
    chips.hidden = !chosen.size;
    for (const row of list.querySelectorAll('.gpick-row')) {
      const on = chosen.has(row.dataset.u);
      row.classList.toggle('on', on);
      row.setAttribute('aria-pressed', String(on));
    }
    next.disabled = !chosen.size;
    next.textContent = chosen.size ? `${action} (${chosen.size})` : action;
  };
  const row = (u) => {
    const taken = exclude.has(u.id);
    return h('button', {
      type: 'button',
      class: `pick-row gpick-row${taken ? ' taken' : ''}`,
      disabled: taken,
      dataset: { u: u.username },
      onclick: () => {
        if (chosen.has(u.username)) chosen.delete(u.username);
        else chosen.set(u.username, u);
        paint();
      },
    }, avatar(u, 'md'), h('span', null, h('b', null, u.displayName, u.verified ? verifiedMark() : null), h('small', null, taken ? 'Déjà dans le groupe' : `@${u.username}`)), h('span', { class: 'gpick-check', 'aria-hidden': 'true' }, icon('check', 'icon-xs')));
  };
  // sections : [{ heading, users }] ; empty : texte quand il n'y a personne
  const show = (sections, empty) => {
    const parts = sections.flatMap(({ heading, users }) => (users.length ? [...(heading ? [h('p', { class: 'pick-head' }, heading)] : []), ...users.map(row)] : []));
    list.replaceChildren(...(parts.length ? parts : [h('p', { class: 'pick-empty' }, empty)]));
    paint();
  };
  let seq = 0;
  const search = debounce(async () => {
    const q = input.value.trim();
    const mine = ++seq;
    try {
      if (!q) {
        const r = await api.get('/api/share/targets');
        if (mine !== seq) return;
        let more = [];
        if (r.users.length < 8) {
          const s = await api.get('/api/suggestions?limit=12').catch(() => ({ users: [] }));
          if (mine !== seq) return;
          const known = new Set(r.users.map((u) => u.username));
          more = (s.users || []).filter((u) => !known.has(u.username)).slice(0, 12 - r.users.length);
        }
        return show([{ heading: 'Récents et amis', users: r.users }, { heading: 'Suggestions', users: more }], 'Cherche un compte par son nom ou son @nom.');
      }
      const r = await api.get(`/api/search/suggest?q=${enc(q)}`);
      if (mine !== seq) return;
      show([{ users: r.users.filter((u) => !u.me) }], `Aucun compte trouvé pour « ${q} ».`);
    } catch {
      if (mine === seq) show([], 'Recherche indisponible. Réessaie dans un instant.');
    }
  }, 200);
  input.addEventListener('input', search);
  search();
  next.addEventListener('click', async () => {
    next.disabled = true;
    try {
      await onDone([...chosen.values()], m);
    } finally {
      if (m.el.isConnected) paint();
    }
  });
  const m = modal(title, h('div', { class: 'modal-body form-stack gpick' }, chips, input, list, h('div', { class: 'gpick-foot' }, next)));
  return m;
}

// Les émojis proposés pour l'icône ; un toucher choisit
function emojiGrid(current, onPick) {
  const grid = h('div', { class: 'gform-emojis', role: 'radiogroup', 'aria-label': 'Icône du groupe' });
  const paint = (sel) => grid.replaceChildren(...GROUP_EMOJIS.map((e) => h('button', {
    type: 'button',
    role: 'radio',
    'aria-checked': String(e === sel),
    'aria-label': e,
    class: e === sel ? 'on' : '',
    onclick: () => {
      paint(e);
      onPick(e);
    },
  }, e)));
  paint(current);
  return grid;
}

// Nom et icône : création (deuxième étape) ou modification par un admin
function groupForm({ title, group = null, users = [], submit, onDone }) {
  let emoji = group?.emoji || '💬';
  const preview = h('span', { class: 'gform-emoji', 'aria-hidden': 'true' }, emoji);
  const name = h('input', { class: 'input', type: 'text', maxlength: 40, placeholder: 'Nom du groupe', 'aria-label': 'Nom du groupe', value: group?.name || '', required: true, autocomplete: 'off' });
  const ok = h('button', { type: 'submit', class: 'btn btn-primary btn-block', disabled: !group }, group ? 'Enregistrer' : 'Créer le groupe');
  name.addEventListener('input', () => (ok.disabled = !name.value.trim()));
  const names = users.map((u) => first(u.displayName));
  const withWho = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} et ${plural(names.length - 3, 'autre')}`;
  const form = h('form', {
    class: 'modal-body form-stack gform',
    onsubmit: async (e) => {
      e.preventDefault();
      const n = name.value.trim();
      if (!n) return;
      ok.disabled = true;
      try {
        const r = await submit({ name: n, emoji });
        m.close();
        onDone(r);
      } catch (err) {
        toast(err.message, 'error');
        ok.disabled = false;
      }
    },
  },
  h('div', { class: 'gform-head' }, preview, name),
  h('p', { class: 'pick-head' }, 'Icône du groupe'),
  emojiGrid(emoji, (e) => {
    emoji = e;
    preview.textContent = e;
  }),
  users.length ? h('p', { class: 'gform-with' }, `Avec ${withWho}`) : null,
  ok);
  const m = modal(title, form);
  if (!group) setTimeout(() => name.focus(), 80);
}

// Nouveau groupe : les membres, puis le nom et l'icône
export function newGroup() {
  pickMembers({
    title: 'Nouveau groupe',
    action: 'Suivant',
    onDone: (users) => groupForm({
      title: 'Nouveau groupe',
      users,
      submit: ({ name, emoji }) => api.post('/api/groups', { name, emoji, usernames: users.map((u) => u.username) }),
      onDone: (r) => {
        if (r.skipped?.length) toast(skippedText(r.skipped));
        navigate(`/messages/groupe/${r.group.id}`);
      },
    }),
  });
}

// La conversation d'un groupe (dans l'écran Messages, à côté de la liste sur ordinateur)
export async function groupThread(ctx, threadHost, groupId, { loadList }) {
  const base = `/api/groups/${groupId}`;
  // Lu d'avance (js/prefetch.js) : affiché aussitôt ; la relecture qui suit marque les messages
  // comme lus. Sinon on l'attend (et il est lu à l'arrivée).
  let data = keptGroup(groupId);
  let opened = !data;
  if (!data) {
    try {
      data = await api.get(base);
    } catch (err) {
      const out = err.code === 'GROUP_EXCLUDED';
      threadHost.append(emptyState(out ? 'ban' : 'users', out ? 'Groupe indisponible' : 'Groupe introuvable', err.message, h('a', { href: '/messages', class: 'btn btn-ghost btn-sm' }, 'Retour aux messages')));
      return;
    }
  }
  ctx.onCleanup(releaseDmVideos);
  const meId = store.user.id;
  let group = data.group;
  let version = group.updatedAt;
  // Sur téléphone, la discussion occupe tout l'écran (sans la barre d'onglets)
  document.body.classList.add('in-chat');
  ctx.onCleanup(() => document.body.classList.remove('in-chat'));
  ctx.title = `${group.name} — Messages`;

  const membersLabel = () => (group.everyone
    ? `Tous les comptes d’AURUM · ${short(group.memberCount)} membre${group.memberCount > 1 ? 's' : ''}`
    : `Groupe · ${plural(group.memberCount, 'membre')}`);
  // Sous le nom : les prénoms des membres (« Léa, Zoé, Yan, toi »)
  const namesLine = () => {
    if (group.everyone) return `${short(group.memberCount)} membre${group.memberCount > 1 ? 's' : ''}`;
    const others = (group.members || []).filter((u) => u.id !== meId).map((u) => first(u.displayName));
    return others.length ? `${others.join(', ')}, toi` : 'Juste toi pour l’instant';
  };

  const scroller = h('div', { class: 'dm-scroll' });
  const msgs = h('div', { class: 'dm-msgs' });
  const seenEl = h('div', { class: 'dm-seen', hidden: true }, 'Vu par tous');
  const typingWho = h('span', { class: 'dm-typing-who' });
  const typing = h('div', { class: 'dm-typing g-typing', hidden: true }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), typingWho);
  // Début de la conversation : l'icône, le nom, les membres (et les règles de « Tout le monde »)
  const intro = h('div', { class: 'dm-intro g-intro', hidden: data.hasMore });
  scroller.append(intro, msgs, seenEl, typing);

  let lastDay = '';
  let lastSender = null; // prénom affiché une fois par série de messages d'une même personne
  let lastBubble = null; // dernière bulle de la série : la seule qui garde la photo
  let lastId = 0;
  let firstId = null;
  let seenUpTo = data.seenUpTo;
  let syncAt = data.now || Date.now(); // repère du serveur : messages modifiés depuis
  let unreadMark = data.unreadFrom ?? null; // séparateur « Non lus » : à l'ouverture seulement
  let sep = null;
  let gone = false; // plus membre (parti, retiré, exclu) ou groupe supprimé
  const act = {};
  const lineOf = (m) => {
    const el = h('div', { class: 'dm-event', dataset: { id: m.id } }, h('span', null, m.event.text));
    el.__msg = m;
    return el;
  };
  const bubbleOf = (m, showName) => {
    const opts = { group: true, showName };
    const el = bubble(m, meId, m.sender || { displayName: 'Compte supprimé' }, act, opts);
    el.__opts = opts;
    return el;
  };
  const appendMsg = (m) => {
    if (msgs.querySelector(`[data-id="${m.id}"]`)) return;
    const day = dayLabel(m.createdAt);
    if (day !== lastDay) {
      msgs.append(h('div', { class: 'dm-day' }, day));
      lastDay = day;
      lastSender = null;
    }
    if (unreadMark !== null && !sep && m.id > unreadMark && m.senderId && m.senderId !== meId) {
      sep = h('div', { class: 'dm-unread' }, h('span', null, 'Non lus'));
      msgs.append(sep);
      lastSender = null;
    }
    if (m.event) {
      msgs.append(lineOf(m));
      lastSender = null;
    } else {
      const cont = m.senderId === lastSender && lastBubble?.parentNode === msgs;
      if (cont) lastBubble.classList.add('g-run');
      lastBubble = bubbleOf(m, !cont);
      msgs.append(lastBubble);
      lastSender = m.senderId;
    }
    lastId = Math.max(lastId, m.id);
  };
  // Page plus ancienne : on reconstruit depuis le début (séparateurs de jour et prénoms justes)
  const prependOlder = (list) => {
    const known = [...msgs.querySelectorAll('.dm-msg, .dm-event')].map((el) => el.__msg).filter(Boolean);
    msgs.replaceChildren();
    lastDay = '';
    lastSender = null;
    lastBubble = null;
    unreadMark = null;
    for (const m of [...list, ...known]) appendMsg(m);
  };
  // « Vu par tous » : sous mon dernier message, quand tous les autres membres l'ont lu
  const paintSeen = () => {
    const last = [...msgs.querySelectorAll('.dm-msg:not(.dm-pending)')].pop();
    seenEl.hidden = seenUpTo === null || seenUpTo === undefined || !last || !last.classList.contains('mine') || Number(last.dataset.id) > seenUpTo;
  };
  // Message modifié (réaction, retrait) : sa bulle est refaite sur place
  const replaceMsg = (m) => {
    const el = msgs.querySelector(`.dm-msg[data-id="${m.id}"]`);
    if (!el) return;
    const next = bubbleOf(m, el.__opts?.showName ?? true);
    next.classList.toggle('g-run', el.classList.contains('g-run'));
    el.replaceWith(next);
    if (lastBubble === el) lastBubble = next;
    if (m.deleted) {
      for (const q of msgs.querySelectorAll(`.dm-quote[data-q="${m.id}"] span`)) q.textContent = 'Message retiré';
      if (replyingTo?.id === m.id) setReply(null);
    }
  };
  for (const m of data.messages) appendMsg(m);
  firstId = data.messages[0]?.id || null;
  paintSeen();
  const toBottom = () => requestAnimationFrame(() => (scroller.scrollTop = scroller.scrollHeight));
  // Beaucoup de messages non lus : on s'arrête au premier ; sinon tout en bas
  const unreadShown = unreadMark === null ? 0 : data.messages.filter((m) => m.id > unreadMark && m.senderId && m.senderId !== meId).length;
  if (sep && unreadShown > 4) requestAnimationFrame(() => (scroller.scrollTop += sep.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 56));
  else toBottom();
  // Ouvert pour de bon : les messages qui arrivent ensuite sont lus en direct, sans « Non lus »
  // (données d'un aperçu gardé : la première relecture complète encore l'ouverture)
  if (opened) unreadMark = null;

  // Plus anciens : en remontant
  let more = data.hasMore;
  scroller.addEventListener('scroll', async () => {
    if (scroller.scrollTop > 60 || !more || !firstId) return;
    more = false;
    const h0 = scroller.scrollHeight;
    const d = await api.get(`${base}?before=${firstId}`).catch(() => null);
    if (!d) {
      more = true;
      return;
    }
    prependOlder(d.messages);
    firstId = d.messages[0]?.id || firstId;
    more = d.hasMore;
    intro.hidden = more;
    scroller.scrollTop = scroller.scrollHeight - h0;
  });

  // Saisie (dans « Tout le monde » : texte et émojis seulement)
  const input = h('textarea', { class: 'dm-input', rows: 1, maxlength: 2000, placeholder: group.everyone ? 'Écrire à tout le monde…' : 'Message…', 'aria-label': 'Message' });
  autosize(input);
  const send = h('button', { type: 'submit', class: 'dm-send', 'aria-label': 'Envoyer', disabled: true, onpointerdown: (e) => e.preventDefault() }, icon('send'));
  const emojis = h('div', { class: 'dm-emojis', hidden: true }, ['😂', '😍', '🔥', '👍', '🙏', '😮', '😢', '🥳', '❤️', '👀', '💯', '✨'].map((e) => h('button', { type: 'button', onclick: () => { input.value += e; input.dispatchEvent(new Event('input')); input.focus(); } }, e)));
  const emojiBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Émojis', onclick: () => emojis.toggleAttribute('hidden') }, icon('smile'));
  let replyingTo = null;
  const replyBar = h('div', { class: 'dm-replying', hidden: true });
  function setReply(m) {
    replyingTo = m;
    replyBar.hidden = !m;
    if (!m) return replyBar.replaceChildren();
    const whoR = m.senderId === meId ? 'toi-même' : first(m.sender?.displayName);
    const snippet = m.video ? '🎥 Vidéo' : m.image ? '📷 Photo' : m.body || 'Publication partagée';
    replyBar.replaceChildren(
      h('span', { class: 'dm-replying-text' }, h('small', null, `Réponse à ${whoR}`), h('b', null, snippet)),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Annuler la réponse', onclick: () => setReply(null) }, icon('x', 'icon-sm')),
    );
    input.focus();
  }
  const sent = (message) => {
    appendMsg(message);
    paintSeen();
    toBottom();
    loadList();
  };
  // Photos et vidéos (groupes privés) : bulle d'attente, envoi, reprise en cas d'échec
  const media = group.everyone ? null : mediaSender({ msgs, toBottom, post: (fields) => api.post(base, fields), done: ({ message }) => sent(message) });
  const photoInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const fileInput = h('input', { type: 'file', accept: 'video/*', hidden: true });
  photoInput.addEventListener('change', () => {
    const files = [...(photoInput.files || [])].slice(0, 6);
    photoInput.value = '';
    for (const f of files) if (media?.sendPhoto(f, replyingTo?.id || null)) setReply(null);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file && media?.sendVideo(file, replyingTo?.id || null)) setReply(null);
  });
  const photoBtn = media ? h('button', { type: 'button', class: 'icon-btn dm-photo-btn', 'aria-label': 'Envoyer une photo', title: 'Envoyer une photo', onclick: () => photoInput.click() }, icon('photo')) : null;
  const videoBtn = media ? h('button', { type: 'button', class: 'icon-btn dm-video-btn', 'aria-label': 'Envoyer une vidéo', title: 'Envoyer une vidéo', onclick: () => fileInput.click() }, icon('camera')) : null;
  let typingSent = 0;
  input.addEventListener('input', () => {
    send.disabled = !input.value.trim();
    if (input.value && Date.now() - typingSent > 3000) {
      typingSent = Date.now();
      api.post(`${base}/typing`).catch(() => {});
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  const form = h('form', {
    class: 'dm-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const body = input.value.trim();
      if (!body || gone) return;
      send.disabled = true;
      try {
        const { message } = await api.post(base, { body, replyTo: replyingTo?.id || undefined });
        setReply(null);
        input.value = '';
        input.dispatchEvent(new Event('input'));
        emojis.hidden = true;
        sent(message);
      } catch (err) {
        toast(err.message, 'error');
        send.disabled = false;
      }
      input.focus();
    },
  }, videoBtn, photoBtn, emojiBtn, input, send, media ? fileInput : null, media ? photoInput : null);
  const compose = h('div', { class: 'dm-compose' }, replyBar, emojis, form);

  // Actions sur un message : réagir, répondre, copier, écrire en privé, retirer, signaler
  const itemBtn = (ic, label, fn, danger) => h('button', { type: 'button', class: `opt-item${danger ? ' danger' : ''}`, onclick: () => { closeSheet(); fn(); } }, h('span', { class: 'opt-ic' }, icon(ic)), label);
  act.reply = (m) => {
    if (!gone) setReply(m);
  };
  act.jump = (id) => {
    const el = msgs.querySelector(`.dm-msg[data-id="${id}"]`);
    if (!el) return toast('Ce message est plus haut dans la conversation.');
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  };
  act.react = async (m, emoji, { only = false } = {}) => {
    if (gone || m.deleted) return;
    const mineNow = m.reactions?.find((r) => r.userId === meId)?.emoji;
    if (only && mineNow === emoji) return; // double toucher : ajoute ❤️, ne le retire pas
    try {
      const { message } = mineNow === emoji ? await api.del(`${base}/messages/${m.id}/react`) : await api.post(`${base}/messages/${m.id}/react`, { emoji });
      replaceMsg(message);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  const removeMsg = async (m) => {
    const mine = m.senderId === meId;
    const text = mine
      ? 'Il disparaît pour tout le groupe. Il restera la mention « Message retiré ».'
      : `Le message de ${first(m.sender?.displayName)} disparaît pour tout le groupe. Il restera « Message retiré par un admin ».`;
    if (!(await confirmDialog('Retirer ce message ?', text, 'Retirer'))) return;
    try {
      const { message } = await api.del(`${base}/messages/${m.id}`);
      replaceMsg(message);
      loadList();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  // « Tout le monde » : l'administration d'AURUM exclut un compte (il pourra être réintégré)
  const excludeUser = async (u) => {
    if (!(await confirmDialog(`Exclure ${u.displayName} ?`, 'Ce compte ne verra plus le groupe « Tout le monde » et ne pourra plus y écrire. Tu pourras le réintégrer depuis les infos du groupe.', 'Exclure'))) return;
    try {
      await api.del(`${base}/members/${u.id}`);
      toast(`${u.displayName} est exclu du groupe`);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  act.menu = (m) => {
    if (m.deleted || gone) return;
    const mine = m.senderId === meId;
    const name = first(m.sender?.displayName);
    const current = m.reactions?.find((r) => r.userId === meId)?.emoji;
    const picker = h('div', { class: 'dm-react-pick', role: 'group', 'aria-label': 'Réagir' }, REACTIONS.map((e) => h('button', { type: 'button', class: e === current ? 'on' : '', 'aria-label': e === current ? `Retirer ${e}` : `Réagir ${e}`, onclick: () => { closeSheet(); act.react(m, e); } }, e)));
    // Qui a réagi
    const by = new Map();
    for (const r of m.reactions || []) {
      if (!by.has(r.emoji)) by.set(r.emoji, []);
      by.get(r.emoji).push(r.userId === meId ? 'toi' : r.name);
    }
    const reacted = by.size ? h('p', { class: 'dm-react-who' }, [...by].map(([e, names]) => h('span', null, `${e} ${names.join(', ')}`))) : null;
    const items = [
      itemBtn('undo', 'Répondre', () => act.reply(m)),
      m.body ? itemBtn('copy', 'Copier le texte', () => copyWithToast(m.body, 'Texte copié')) : null,
      !mine && m.sender?.username ? itemBtn('send', `Écrire à ${name} en privé`, () => navigate(`/messages/${enc(m.sender.username)}`)) : null,
      mine || group.me.admin ? itemBtn('trash', mine ? 'Retirer pour tout le monde' : 'Retirer ce message', () => removeMsg(m), true) : null,
      !mine && group.everyone && group.me.admin && m.sender?.username ? itemBtn('userMinus', `Exclure ${name} du groupe`, () => excludeUser(m.sender), true) : null,
      !mine ? itemBtn('flag', 'Signaler', () => reportDialog('groupmsg', m.id, 'Signaler le message'), true) : null,
    ].filter(Boolean);
    openSheet({ title: mine ? 'Ton message' : `Message de ${name}`, body: h('div', { class: 'dm-actions' }, picker, reacted, h('div', { class: 'opt-list' }, items)) });
  };

  // En-tête : icône, nom, prénoms des membres ; un toucher ouvre les infos du groupe
  const headIcon = h('span', { class: 'g-head-ic' });
  const headName = h('b');
  const sub = h('small');
  const who = h('button', { type: 'button', class: 'dm-who g-who', 'aria-label': 'Infos du groupe', onclick: () => openInfo() }, headIcon, h('span', null, headName, sub));
  const infoBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Infos du groupe', onclick: () => openInfo() }, icon('moreH'));
  const paintHead = () => {
    headIcon.replaceChildren(groupAvatar(group, 'sm'));
    headName.replaceChildren(h('span', { class: 'g-name' }, group.name), group.me.muted ? h('span', { class: 'g-muted', title: 'En sourdine' }, icon('bellOff', 'icon-xs')) : null);
    sub.textContent = namesLine();
    intro.replaceChildren(
      groupAvatar(group, 'xl'),
      h('b', null, group.name),
      h('small', null, membersLabel()),
      ...(group.everyone ? RULES.map((t) => h('p', { class: 'g-rules' }, t)) : []),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => openInfo() }, 'Infos du groupe'),
    );
  };
  // Infos du groupe à jour (renvoyées par le serveur après un changement)
  const applyGroup = (g) => {
    if (!g?.name) return;
    group = g;
    version = g.updatedAt;
    paintHead();
  };
  paintHead();

  // Infos du groupe : icône, nom, sourdine, membres (et ce que peuvent faire les admins), quitter
  const opt = itemBtn;
  function openInfo() {
    const g = group;
    const members = g.members || [];
    const hero = h('div', { class: 'ginfo-hero' },
      groupAvatar(g, 'xl'),
      h('b', null, g.name),
      h('small', null, membersLabel()),
      !g.everyone && g.me.admin && !gone ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { closeSheet(); editGroup(); } }, icon('pen', 'icon-sm'), 'Modifier le nom ou l’icône') : null);
    const rules = g.everyone ? h('div', { class: 'ginfo-note' }, RULES.map((t) => h('p', null, t))) : null;
    const actions = gone ? null : h('div', { class: 'opt-list' },
      opt(g.me.muted ? 'bellRing' : 'bellOff', g.me.muted ? 'Réactiver les notifications' : 'Mettre en sourdine', toggleMute),
      !g.everyone && g.me.admin ? opt('userPlus', 'Ajouter des membres', addMembers) : null,
      g.everyone && g.me.admin ? opt('userPlus', 'Réintégrer un compte exclu', readmit) : null);
    const list = g.everyone ? null : h('div', { class: 'ginfo-members' }, h('p', { class: 'pick-head' }, plural(members.length, 'membre')), ...members.map(memberRow));
    const leaveList = g.everyone || gone ? null : h('div', { class: 'opt-list' }, opt('logout', 'Quitter le groupe', leave, true));
    openSheet({ title: 'Infos du groupe', body: h('div', { class: 'ginfo' }, hero, rules, actions, list, leaveList), tall: !g.everyone });
  }
  const memberRow = (u) => h('button', { type: 'button', class: 'pick-row ginfo-member', onclick: () => memberActions(u) },
    avatar(u, 'md', { presence: true }),
    h('span', null, h('b', null, u.id === meId ? 'Toi' : u.displayName, u.verified ? verifiedMark() : null), h('small', null, `@${u.username}`)),
    u.role === 'admin' ? h('span', { class: 'ginfo-tag' }, 'Admin') : null);
  function memberActions(u) {
    if (u.id === meId) {
      closeSheet();
      return navigate(`/@${enc(u.username)}`);
    }
    const name = first(u.displayName);
    const admin = group.me.admin && !gone;
    openSheet({ title: u.displayName, body: h('div', { class: 'opt-list' },
      opt('user', 'Voir le profil', () => navigate(`/@${enc(u.username)}`)),
      opt('send', `Écrire à ${name} en privé`, () => navigate(`/messages/${enc(u.username)}`)),
      admin ? opt('shield', u.role === 'admin' ? 'Retirer le rôle d’admin' : 'Nommer admin du groupe', () => setAdmin(u, u.role !== 'admin')) : null,
      admin ? opt('userMinus', `Retirer ${name} du groupe`, () => removeMember(u), true) : null) });
  }
  function editGroup() {
    groupForm({
      title: 'Modifier le groupe',
      group,
      submit: ({ name, emoji }) => api.patch(base, { name, emoji }),
      onDone: (r) => {
        applyGroup(r.group);
        fetchNew();
        loadList();
      },
    });
  }
  async function toggleMute() {
    try {
      const r = await api.post(`${base}/mute`, { muted: !group.me.muted });
      group.me.muted = r.muted;
      store.setCounters(r.counters);
      paintHead();
      loadList();
      toast(r.muted ? 'Groupe en sourdine : plus de notifications' : 'Notifications réactivées');
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  function addMembers() {
    pickMembers({
      title: 'Ajouter des membres',
      action: 'Ajouter',
      exclude: new Set((group.members || []).map((u) => u.id)),
      onDone: async (users, m) => {
        try {
          const r = await api.post(`${base}/members`, { usernames: users.map((u) => u.username) });
          m.close();
          applyGroup(r.group);
          if (r.added.length) toast(r.added.length > 1 ? `${r.added.length} personnes ajoutées au groupe` : `${first(r.added[0].displayName)} fait maintenant partie du groupe`);
          if (r.skipped.length) toast(skippedText(r.skipped), r.added.length ? 'ok' : 'error');
          fetchNew();
          loadList();
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    });
  }
  function readmit() {
    pickUser('Réintégrer un compte', async (u) => {
      try {
        const r = await api.post(`${base}/members`, { usernames: [u.username] });
        toast(r.added.length ? `${u.displayName} peut de nouveau écrire dans « Tout le monde »` : `${u.displayName} n’était pas exclu`);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }
  async function setAdmin(u, on) {
    try {
      const r = await api.post(`${base}/admins/${u.id}`, { admin: on });
      applyGroup(r.group);
      toast(on ? `${first(u.displayName)} est maintenant admin du groupe` : `${first(u.displayName)} n’est plus admin du groupe`);
      fetchNew();
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  async function removeMember(u) {
    if (!(await confirmDialog(`Retirer ${u.displayName} du groupe ?`, 'Cette personne ne verra plus les nouveaux messages du groupe.', 'Retirer'))) return;
    try {
      const r = await api.del(`${base}/members/${u.id}`);
      applyGroup(r.group);
      fetchNew();
      loadList();
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  async function leave() {
    if (!(await confirmDialog('Quitter le groupe ?', 'Tu ne recevras plus ses messages. Pour revenir, un admin du groupe devra t’ajouter.', 'Quitter'))) return;
    try {
      const r = await api.post(`${base}/leave`);
      store.setCounters(r.counters);
      gone = true;
      forget((key) => key === '/api/conversations' || key === base);
      navigate('/messages', { replace: true });
      toast('Tu as quitté le groupe');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // Plus membre (retiré, exclu) ou groupe supprimé : la saisie laisse place à un mot
  let poll = 0;
  function lost(text) {
    if (gone) return;
    gone = true;
    clearTimeout(poll);
    compose.replaceWith(h('p', { class: 'dm-blocked' }, text));
    loadList();
  }

  // « Léa écrit… », « Léa et Zoé écrivent… »
  const typers = new Map();
  let typingTimer = 0;
  const paintTyping = () => {
    const now = Date.now();
    for (const [id, t] of typers) if (t.until < now) typers.delete(id);
    const names = [...typers.values()].map((t) => t.name);
    typing.hidden = !names.length;
    typingWho.textContent = names.length === 1 ? `${names[0]} écrit…` : names.length === 2 ? `${names[0]} et ${names[1]} écrivent…` : names.length ? `${names.length} personnes écrivent…` : '';
    clearTimeout(typingTimer);
    if (names.length) typingTimer = setTimeout(paintTyping, 1000);
  };
  const showTyping = (list) => {
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    const until = Date.now() + (isPolling() && !pushing() ? 6500 : 4000);
    for (const t of list) if (t.id !== meId) typers.set(t.id, { name: t.name, until });
    paintTyping();
    if (atBottom) toBottom();
  };
  ctx.onCleanup(() => clearTimeout(typingTimer));

  // Ouverture signalée au serveur : liste des conversations et pastilles relues
  const markOpened = () => {
    opened = true;
    forget((key) => key === '/api/conversations' || key === base);
    preload('/api/conversations').catch(() => {});
    if (isPolling()) api.get('/api/counters').then((c) => store.setCounters(c)).catch(() => {});
  };
  if (opened) markOpened();

  // Temps réel : messages, réactions, « Vu par tous », « écrit… », membres ; sur Vercel, relecture
  // toutes les 3 secondes
  const fetchNew = async () => {
    if (gone) return;
    const d = await api.get(`${base}?after=${lastId}&since=${syncAt}&v=${version}`).catch((err) => {
      if (err.status === 404 || err.status === 403) lost(err.message);
      return null;
    });
    if (!d || gone) return;
    if (!opened) markOpened();
    applyGroup(d.group); // membres, nom ou icône changés
    if (d.now) syncAt = d.now;
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    for (const m of d.messages) appendMsg(m);
    for (const m of d.changed || []) replaceMsg(m);
    unreadMark = null;
    const theirs = d.messages.filter((m) => m.senderId && m.senderId !== meId);
    if (theirs.length) {
      playNotifSound('soft');
      for (const m of theirs) typers.delete(m.senderId);
    }
    if (d.seenUpTo !== undefined) seenUpTo = d.seenUpTo;
    const seenWas = seenEl.hidden;
    paintSeen();
    // Nouveau message ou « Vu par tous » qui apparaît : on reste collé en bas
    if ((d.messages.length || seenEl.hidden !== seenWas) && atBottom) toBottom();
    if (d.typing?.length) showTyping(d.typing);
    else paintTyping();
  };
  const here = (d) => Number(d?.groupId ?? d?.group?.id) === groupId;
  const offs = [
    // Un message arrive : relu auprès du serveur (il est ainsi marqué comme lu)
    store.on('rt:gmessage', (d) => here(d) && fetchNew()),
    store.on('rt:gmsgupdate', (d) => here(d) && d.message && replaceMsg(d.message)),
    store.on('rt:gread', (d) => here(d) && fetchNew()),
    store.on('rt:gtyping', (d) => here(d) && d.from && showTyping([d.from])),
    store.on('rt:gchange', (d) => {
      if (!here(d)) return;
      if (d.removed) lost('Tu ne fais plus partie de ce groupe.');
      else fetchNew();
    }),
    // Évènements instantanés (Ably) qui reprennent : la conversation est relue aussitôt
    store.on('rt:push', (up) => {
      if (up) fetchNew();
      loop();
    }),
  ];
  // Sur Vercel, relecture toutes les 3 secondes ; toutes les 20 s quand Ably envoie les évènements
  // (« Tout le monde » : « écrit… » lu à ces relectures, pour ménager le quota gratuit d'Ably)
  let left = false;
  const loop = () => {
    clearTimeout(poll);
    if (left || gone || !isPolling()) return;
    poll = setTimeout(async () => {
      if (!document.hidden) await fetchNew().catch(() => {});
      loop();
    }, pushing() ? 20000 : 3000);
  };
  loop();
  if (!opened) fetchNew();
  ctx.onCleanup(() => {
    left = true;
    offs.forEach((fn) => fn());
    clearTimeout(poll);
  });

  threadHost.append(
    h('header', { class: 'dm-head' }, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Retour', onclick: () => navigate('/messages') }, icon('back')), who, infoBtn),
    scroller,
    compose,
  );
  setTimeout(() => input.focus(), 100);
}

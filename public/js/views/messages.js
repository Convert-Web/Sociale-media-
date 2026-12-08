// Messagerie : conversations et discussion en temps réel (« Vu », « écrit… »), vidéos partagées,
// vidéos filmées ou choisies sur le téléphone (en qualité d'origine), émojis, signalement d'un
// message, blocage. Flamme 🔥 : les jours où l'on s'envoie des vidéos comptent double.
// Les groupes (js/views/groups.js) s'affichent dans la même liste et réutilisent les bulles.
import { api, enc, forget, preload } from '../api.js';
import { keptThread } from '../prefetch.js';
import { store, isPolling, fastPoll, pushing } from '../store.js';
import { navigate } from '../router.js';
import { h, icon, avatar, spinner, emptyState, clock, dayLabel, richText, autosize, toast, modal, debounce, verifiedMark, short, confirmDialog, lightbox, shrinkImage, copyWithToast } from '../dom.js';
import { translateLink, myLang } from '../components/translate.js';
import { sensitive } from '../components/sensitive.js';
import { reportDialog } from '../components/report.js';
import { openSheet, closeSheet } from '../components/sheet.js';
import { chatRows, streakChip, FLAME_LEVELS, flameLevel, flamesLabel } from './inbox.js';
import { groupThread, newGroup } from './groups.js';
import { playNotifSound } from '../notify.js';
import { readVideoInfo, uploadVideo, isVideoFile, noSave, clockLabel, saveData } from '../components/video.js';
import { holdUpload } from '../components/uploads.js';
import { openUserStories, storiesBar } from '../components/stories.js';

// Réactions possibles (même liste que le serveur)
export const REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍', '🔥', '🙏'];
// Un à trois émojis seuls : affichés en grand, sans bulle
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*\s*){1,3}$/u;
// Extrait d'un message cité (réponse)
const quoteText = (q) => (q.kind === 'deleted' ? 'Message retiré' : q.kind === 'video' ? '🎥 Vidéo' : q.kind === 'photo' ? '📷 Photo' : q.kind === 'post' ? 'Publication partagée' : q.body);

// Choisir un compte (nouveau message). onGroup : « Nouveau groupe » proposé en tête.
export function pickUser(title, onPick, { onGroup = null } = {}) {
  const input = h('input', { class: 'input', type: 'search', placeholder: 'Rechercher un compte', autofocus: true });
  const groupBtn = onGroup
    ? h('button', { type: 'button', class: 'pick-row pick-new-group', onclick: () => { m.close(); onGroup(); } }, h('span', { class: 'pick-new-ic' }, icon('friends')), h('span', null, h('b', null, 'Nouveau groupe'), h('small', null, 'Discute avec plusieurs personnes à la fois')))
    : null;
  const list = h('div', { class: 'pick-list' });
  const paint = (users, empty = null, heading = null) =>
    list.replaceChildren(
      ...(heading && users.length ? [h('p', { class: 'pick-head' }, heading)] : []),
      ...(users.length ? users.map((u) => h('button', { type: 'button', class: 'pick-row', onclick: () => { m.close(); onPick(u); } }, avatar(u, 'md'), h('span', null, h('b', null, u.displayName, u.verified ? verifiedMark() : null), h('small', null, `@${u.username}`)))) : [h('p', { class: 'pick-empty' }, empty)]),
    );
  let seq = 0;
  const search = debounce(async () => {
    const q = input.value.trim();
    const mine = ++seq;
    try {
      if (!q) {
        const r = await api.get('/api/share/targets');
        if (mine !== seq) return;
        if (r.users.length) return paint(r.users, null, 'Récents et amis');
        // Nouveau compte : quelques comptes à découvrir
        const s = await api.get('/api/suggestions?limit=8').catch(() => ({ users: [] }));
        if (mine !== seq) return;
        return paint((s.users || []).slice(0, 8), 'Cherche un compte par son nom ou son @nom.', 'Suggestions');
      }
      const r = await api.get(`/api/search/suggest?q=${enc(q)}`);
      if (mine !== seq) return;
      paint(r.users.filter((u) => !u.me), `Aucun compte trouvé pour « ${q} ».`);
    } catch {
      if (mine === seq) paint([], 'Recherche indisponible. Réessaie dans un instant.');
    }
  }, 200);
  input.addEventListener('input', search);
  search();
  const m = modal(title, h('div', { class: 'modal-body form-stack' }, groupBtn, input, list));
}

// « Nouveau message » : un compte, ou un nouveau groupe
export const newChat = () => pickUser('Nouveau message', (u) => navigate(`/messages/${enc(u.username)}`), { onGroup: newGroup });

// Fenêtre « Votre flamme » : palier, progression, ce qui compte aujourd'hui, record, règles, paliers
function flameSheet(st, name) {
  const alive = st?.flames >= 2 && st.level;
  const lv = alive ? st.level : null;
  const big = (e) => h('span', { class: 'flame-big', 'aria-hidden': 'true' }, e);
  const hero = alive
    ? h('div', { class: `flame-hero lvl-${lv.key}` }, big(lv.emoji), h('b', null, lv.name), h('span', null, `${flamesLabel(st.flames)} avec ${name}`))
    : st?.gone
      ? h('div', { class: 'flame-hero out' }, big('🕯️'), h('b', null, 'Flamme éteinte'), h('span', null, `${st.gone.level.emoji} ${flamesLabel(st.gone.flames)} : rallumez-la avant minuit, une vidéo chacun.`))
      : h('div', { class: 'flame-hero none' }, big('🔥'), h('b', null, 'Pas encore de flamme'), h('span', null, `Écrivez-vous deux jours de suite, ${name} et toi, ou envoyez-vous une vidéo chacun aujourd’hui.`));
  let progress = null;
  if (alive && st.next) {
    const pct = Math.max(4, Math.min(100, Math.round(((st.flames - lv.min) / (st.next.min - lv.min)) * 100)));
    progress = h('div', { class: 'flame-progress' }, h('span', { class: 'flame-track' }, h('i', { style: { width: `${pct}%` } })), h('small', null, `Encore ${st.next.left} pour ${st.next.emoji} ${st.next.name}`));
  } else if (alive) {
    progress = h('div', { class: 'flame-progress' }, h('small', null, 'Le palier le plus haut : bravo à vous deux !'));
  }
  const row = (ok, text, gain) => h('li', { class: ok ? 'ok' : '' }, h('span', { class: 'flame-check', 'aria-hidden': 'true' }, ok ? '✓' : ''), h('span', null, text), h('b', null, gain));
  const today = h('div', { class: 'flame-block' }, h('p', { class: 'flame-sub' }, 'Aujourd’hui'),
    h('ul', { class: 'flame-today' },
      row(Boolean(st?.mine && st?.theirs), 'Vous vous êtes écrit tous les deux', '+1'),
      row(Boolean(st?.boosted), 'Une vidéo chacun', '×2'),
      row(Boolean(st?.quick), 'Réponse éclair : en vidéo, en moins d’une heure', '+1')));
  const best = st?.best || 0;
  const record = best >= 2 ? h('p', { class: 'flame-record' }, `Votre record : ${flameLevel(best)?.emoji || '🔥'} ${flamesLabel(best)}`) : null;
  const rules = h('div', { class: 'flame-block' }, h('p', { class: 'flame-sub' }, 'Comment ça marche'),
    h('ul', { class: 'flame-rules' },
      h('li', null, 'Chaque jour où vous vous écrivez tous les deux : +1 🔥'),
      h('li', null, 'Une vidéo chacun dans la journée : elle compte double'),
      h('li', null, 'Répondre en vidéo à une vidéo en moins d’une heure : +1 🔥'),
      h('li', null, 'Un jour oublié ? Le lendemain, une vidéo chacun rallume la flamme (une fois par semaine)'),
      h('li', null, 'Sinon, elle s’éteint à minuit (heure de Paris)')));
  const levels = h('div', { class: 'flame-levels' }, FLAME_LEVELS.map((l) => h('span', { class: lv?.key === l.key ? 'on' : '' }, h('i', { 'aria-hidden': 'true' }, l.emoji), h('b', null, l.name), h('small', null, String(l.min)))));
  return h('div', { class: 'flame-sheet' }, hero, progress, today, record, rules, levels);
}

// Félicitations (une seule fois chacune, décidé par le serveur) : flamme allumée, nouveau palier,
// flamme rallumée, nouveau record
function showCelebration(c, name) {
  if (!c?.level) return;
  const title = c.kind === 'lit' ? 'La flamme est allumée !' : c.kind === 'revive' ? 'Flamme rallumée !' : c.kind === 'record' ? 'Nouveau record !' : `Nouveau palier : ${c.level.name} !`;
  document.querySelector('.flame-party')?.remove();
  const card = h('div', { class: `flame-party lvl-${c.level.key}`, role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'flame-party-emoji', 'aria-hidden': 'true' }, c.level.emoji),
    h('b', null, title),
    h('small', null, `${flamesLabel(c.flames)} avec ${name}${c.record && c.kind !== 'record' ? ' · nouveau record !' : ''}`));
  document.body.append(card);
  let gone = false;
  const bye = () => {
    if (gone) return;
    gone = true;
    card.classList.add('out');
    setTimeout(() => card.remove(), 300);
  };
  card.addEventListener('click', bye);
  setTimeout(bye, 3000);
}

// Vidéo envoyée en message : aperçu, puis lecture au toucher (son compris), commandes du téléphone
// Vidéos des messages : chacune commence à se charger dès qu'elle arrive à l'écran, pour partir
// aussitôt au toucher. Quatre au plus restent chargées (les plus anciennes qui ne jouent pas sont
// libérées) ; rien d'avance en mode « économie de données ».
const dmWarm = []; // de la plus ancienne à la plus récente
const dmSeen = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries) => {
    for (const e of entries) {
      e.target.__visible = e.isIntersecting;
      if (e.isIntersecting) e.target.__warm?.();
    }
  })
  : null;
function unload(el) {
  el.removeAttribute('src');
  el.preload = 'none';
  el.load();
}
// Conversation quittée : ses vidéos cessent de se charger
export function releaseDmVideos() {
  dmSeen?.disconnect();
  for (const el of dmWarm.splice(0)) unload(el);
}

function videoBubble(v) {
  if (!v || v.unavailable) return h('div', { class: 'dm-post gone' }, icon('eyeOff', 'icon-sm'), 'Vidéo indisponible');
  const ratio = v.width && v.height ? Math.min(16 / 9, Math.max(9 / 16, v.width / v.height)) : 9 / 16;
  const el = noSave(h('video', { class: 'dm-video-el', poster: v.poster || undefined, preload: 'none', playsinline: true, 'webkit-playsinline': '' }));
  el.playsInline = true;
  const play = h('span', { class: 'dm-video-play', 'aria-hidden': 'true' }, h('span', null, icon('play')));
  const dur = v.duration ? h('span', { class: 'dm-video-dur' }, clockLabel(v.duration)) : null;
  const box = h('div', { class: 'dm-video', style: { aspectRatio: String(ratio) }, role: 'button', tabindex: 0, 'aria-label': 'Lire la vidéo' }, el, play, dur);
  box.__warm = () => {
    if (el.getAttribute('src') || saveData()) return;
    el.preload = 'auto';
    el.src = v.url;
    dmWarm.push(el);
    // Au-delà de quatre : la plus ancienne qui n'est plus à l'écran et que l'on n'a pas lancée est
    // libérée (rechargée si elle revient à l'écran)
    if (dmWarm.length > 4) {
      const i = dmWarm.findIndex((x) => !x.parentElement?.__visible && x.paused && !x.controls);
      if (i >= 0) unload(dmWarm.splice(i, 1)[0]);
    }
  };
  dmSeen?.observe(box);
  const start = () => {
    box.removeEventListener('click', start);
    box.removeAttribute('role');
    box.removeAttribute('tabindex');
    play.remove();
    dur?.remove();
    if (el.getAttribute('src') !== v.url) el.src = v.url;
    el.controls = true;
    el.play().catch(() => {});
  };
  box.addEventListener('click', start);
  box.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && box.getAttribute('role') && (e.preventDefault(), start()));
  return box;
}

// Photo envoyée en message : aperçu à la bonne taille, agrandie au toucher
function photoBubble(img) {
  const ratio = img.ratio ? Math.min(16 / 9, Math.max(9 / 16, img.ratio)) : 3 / 4;
  const pic = h('img', { src: img.url, alt: 'Photo', loading: 'lazy', decoding: 'async', draggable: 'false' });
  pic.addEventListener('error', () => pic.closest('.dm-photo')?.replaceWith(h('div', { class: 'dm-post gone' }, icon('eyeOff', 'icon-sm'), 'Photo indisponible')), { once: true });
  return h('button', { type: 'button', class: 'dm-photo', style: { aspectRatio: String(ratio) }, 'aria-label': 'Agrandir la photo', onclick: () => lightbox(img.url) }, pic);
}

// Réponse à une story : miniature (un toucher rouvre la story tant qu'elle est en ligne)
function storyChip(m, mine, meId, other) {
  const st = m.story;
  const label = h('small', { class: 'dm-story-label' }, mine ? 'Tu as répondu à sa story' : 'A répondu à ta story');
  if (st.expired || !st.image) return h('div', { class: 'dm-story-wrap' }, label, h('div', { class: 'dm-story gone' }, st.expired ? 'Story expirée' : 'Story'));
  const owner = st.ownerId === meId ? store.user.username : other.username;
  return h('div', { class: 'dm-story-wrap' }, label, h('button', { type: 'button', class: 'dm-story', 'aria-label': 'Revoir la story', onclick: () => openUserStories(owner, { startId: st.id }) }, h('img', { src: st.image, alt: '' }), st.video ? h('span', { class: 'dm-story-play', 'aria-hidden': 'true' }, icon('play', 'icon-xs')) : null));
}

// Réactions sous une bulle : regroupées par émoji ; un toucher sur la sienne la retire
function reactionsRow(m, meId, act) {
  const by = new Map();
  for (const r of m.reactions || []) {
    if (!by.has(r.emoji)) by.set(r.emoji, { n: 0, mine: false });
    const x = by.get(r.emoji);
    x.n += 1;
    if (r.userId === meId) x.mine = true;
  }
  return h('div', { class: 'dm-reacts' }, [...by].map(([emoji, x]) => h('button', {
    type: 'button',
    class: `dm-react${x.mine ? ' mine' : ''}`,
    'aria-label': x.mine ? `Retirer ta réaction ${emoji}` : `Réagir ${emoji}`,
    onclick: (e) => {
      e.stopPropagation();
      act.react?.(m, emoji);
    },
  }, emoji, x.n > 1 ? h('small', null, String(x.n)) : null)));
}

// Bulle d'un message. Groupe (opts.group) : other est l'auteur du message ; opts.showName affiche
// son prénom au-dessus (premier message d'une série).
export function bubble(m, meId, other, act = {}, opts = {}) {
  const mine = m.senderId === meId;
  const parts = [];
  if (opts.showName && !mine) {
    const hue = (Number(m.senderId) * 47) % 360;
    parts.push(h('small', { class: 'dm-name', style: { '--h': String(hue) } }, String(other?.displayName || 'Quelqu’un').split(' ')[0]));
  }
  if (m.deleted) {
    parts.push(h('div', { class: 'dm-bubble dm-deleted' }, mine ? 'Tu as retiré ce message' : m.deletedBy === 'admin' ? 'Message retiré par un admin' : 'Message retiré'));
  } else {
    if (m.story) parts.push(storyChip(m, mine, meId, other));
    if (m.replyTo) {
      const q = m.replyTo;
      const whoQ = q.senderId === meId ? 'toi' : q.senderName || String(other?.displayName || '').split(' ')[0];
      parts.push(h('button', { type: 'button', class: 'dm-quote', dataset: { q: String(q.id) }, onclick: () => act.jump?.(q.id) }, h('small', null, mine ? `Tu as répondu à ${whoQ}` : `A répondu à ${whoQ}`), h('span', null, quoteText(q))));
    }
    if (m.video) parts.push(videoBubble(m.video));
    if (m.image) parts.push(photoBubble(m.image));
    if (!m.video && !m.image && !m.story && (m.post || !m.body)) {
      parts.push(
        !m.post || m.post.unavailable
          ? h('div', { class: 'dm-post gone' }, icon('eyeOff', 'icon-sm'), 'Publication indisponible')
          : h('a', { href: `/@${enc(m.post.author.username)}/video/${m.post.id}`, class: 'dm-post' }, m.post.image ? h('img', { src: m.post.image, alt: '' }) : h('span', { class: `dm-post-text bg-${m.post.bg || 'violet'}` }, m.post.body), h('span', { class: 'dm-post-meta' }, avatar(m.post.author, 'xs'), h('b', null, m.post.author.displayName)), h('span', { class: 'dm-post-play' }, icon('play', 'icon-sm'))),
      );
    }
    if (m.body) {
      const big = !m.flagged && EMOJI_ONLY.test(m.body.trim());
      const text = h('div', { class: 'dm-text' }, richText(m.body));
      const content = m.flagged && !mine ? sensitive(text, m.flagged) : text;
      const tr = !mine && !big && m.lang && m.lang !== myLang() ? translateLink([m.body], m.lang, { small: true, show: ([t]) => text.replaceChildren(richText(t)), hide: () => text.replaceChildren(richText(m.body)) }) : null;
      parts.push(h('div', { class: `dm-bubble${big ? ' dm-emoji' : ''}` }, content, tr));
    }
    if (m.reactions?.length) parts.push(reactionsRow(m, meId, act));
  }
  const more = m.deleted ? null : h('button', { type: 'button', class: 'dm-more', 'aria-label': 'Actions sur le message', onclick: (e) => { e.stopPropagation(); act.menu?.(m); } }, icon('moreH', 'icon-sm'));
  const hint = h('span', { class: 'dm-swipe', 'aria-hidden': 'true' }, icon('undo', 'icon-sm'));
  const face = mine ? null : opts.group && other?.username ? h('a', { href: `/@${enc(other.username)}`, class: 'dm-face', 'aria-label': `Profil de ${other.displayName}`, onclick: (e) => e.stopPropagation() }, avatar(other, 'xs')) : avatar(other, 'xs');
  const el = h('div', { class: `dm-msg${mine ? ' mine' : ''}${m.deleted ? ' is-deleted' : ''}${opts.group ? ' in-group' : ''}`, dataset: { id: m.id }, title: clock(m.createdAt) }, hint, face, h('div', { class: 'dm-stack' }, parts), more);
  el.__msg = m;
  if (!m.deleted) gestures(el, m, act);
  return el;
}

// Gestes sur un message : appui long ou clic droit (menu), double toucher (❤️), glisser vers la
// droite (répondre)
function gestures(el, m, act) {
  let start = null;
  let timer = 0;
  let lastTap = 0;
  let dx = 0;
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    act.menu?.(m);
  });
  el.addEventListener('dblclick', (e) => {
    if (e.target.closest('video, a, .dm-react, .dm-more')) return;
    act.react?.(m, '❤️', { only: true });
  });
  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || e.target.closest('.dm-react, .dm-more, video[controls]')) return;
    start = { x: e.clientX, y: e.clientY, touch: e.pointerType !== 'mouse' };
    dx = 0;
    clearTimeout(timer);
    if (start.touch) {
      timer = setTimeout(() => {
        start = null;
        navigator.vibrate?.(8);
        act.menu?.(m);
      }, 480);
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (!start) return;
    const mx = e.clientX - start.x;
    const my = e.clientY - start.y;
    if (Math.abs(mx) > 8 || Math.abs(my) > 8) clearTimeout(timer);
    if (!start.touch || Math.abs(my) > 24) return;
    dx = Math.max(0, Math.min(72, mx));
    if (dx > 6) {
      el.style.transform = `translateX(${dx}px)`;
      el.classList.toggle('swipe-ready', dx > 54);
    }
  });
  const end = (e, cancelled = false) => {
    clearTimeout(timer);
    if (!start) return;
    const wasTouch = start.touch;
    start = null;
    el.style.transform = '';
    el.classList.remove('swipe-ready');
    if (cancelled) return;
    if (dx > 54) {
      dx = 0;
      act.reply?.(m);
      return;
    }
    // Double toucher (téléphone) : ❤️
    if (wasTouch && dx < 6 && !e.target.closest('video, a, button')) {
      const now = Date.now();
      if (now - lastTap < 320) {
        lastTap = 0;
        act.react?.(m, '❤️', { only: true });
      } else {
        lastTap = now;
      }
    }
    dx = 0;
  };
  el.addEventListener('pointerup', (e) => end(e));
  el.addEventListener('pointercancel', (e) => end(e, true));
}

// Bulle d'une vidéo ou d'une photo en cours d'envoi : aperçu, pourcentage, reprise en cas d'échec
function pendingBubble() {
  const img = h('img', { alt: '', hidden: true });
  const label = h('b', null, 'Préparation…');
  const bar = h('i', { class: 'dm-up-bar' });
  const retry = h('button', { type: 'button', class: 'dm-up-retry', hidden: true }, 'Réessayer');
  const box = h('div', { class: 'dm-video dm-up', style: { aspectRatio: String(9 / 16) } }, img, h('span', { class: 'dm-up-state' }, label), h('span', { class: 'dm-up-track' }, bar), retry);
  const el = h('div', { class: 'dm-msg mine dm-pending' }, h('div', { class: 'dm-stack' }, box));
  return {
    el,
    poster(url, ratio) {
      if (url) {
        img.src = url;
        img.hidden = false;
      }
      if (ratio) box.style.aspectRatio = String(Math.min(16 / 9, Math.max(9 / 16, ratio)));
    },
    state(text, p = null) {
      box.classList.remove('failed');
      retry.hidden = true;
      label.textContent = text;
      if (p !== null) bar.style.transform = `scaleX(${Math.max(0.02, Math.min(1, p))})`;
    },
    failed(text, onRetry) {
      box.classList.add('failed');
      label.textContent = text;
      retry.hidden = false;
      retry.onclick = (e) => {
        e.stopPropagation();
        onRetry();
      };
    },
  };
}

// Envoi d'une vidéo (qualité d'origine, en morceaux) ou d'une photo dans une discussion (messages
// privés et groupes). post(champs) envoie le message, done(réponse) l'affiche. Renvoie false si le
// fichier ne convient pas.
export function mediaSender({ msgs, toBottom, post, done }) {
  function sendVideo(file, replyTo = null) {
    if (!isVideoFile(file)) {
      toast('Choisis une vidéo.', 'error');
      return false;
    }
    const p = pendingBubble();
    msgs.append(p.el);
    toBottom();
    const memo = {};
    let info = null;
    const attempt = async () => {
      const release = holdUpload(); // pas de mise à jour de l'application pendant l'envoi
      try {
        p.state('Préparation…', 0);
        if (!info) {
          info = await readVideoInfo(file);
          p.poster(info.poster ? URL.createObjectURL(info.poster) : null, info.width && info.height ? info.width / info.height : null);
        }
        const video = await uploadVideo(file, info, (step, f) => p.state(step === 'prepare' ? 'Préparation…' : `Envoi ${Math.min(99, Math.round((f || 0) * 100))} %`, step === 'prepare' ? 0 : f), memo);
        p.state('Envoi…', 1);
        const res = await post({ videoId: video.id, replyTo: replyTo || undefined });
        p.el.remove();
        done(res);
        if (info.url) URL.revokeObjectURL(info.url);
      } catch (err) {
        p.failed(err.status === 0 ? 'Connexion perdue' : err.message || 'Envoi impossible', attempt);
      } finally {
        release();
      }
    };
    attempt();
    return true;
  }
  function sendPhoto(file, replyTo = null) {
    if (!String(file.type || '').startsWith('image/') && !/\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name || '')) {
      toast('Choisis une photo.', 'error');
      return false;
    }
    const p = pendingBubble();
    const local = URL.createObjectURL(file);
    let ratio = null;
    const probe = new Image();
    probe.onload = () => {
      ratio = probe.naturalWidth && probe.naturalHeight ? probe.naturalWidth / probe.naturalHeight : null;
      p.poster(local, ratio);
    };
    probe.src = local;
    p.el.classList.add('is-photo');
    msgs.append(p.el);
    toBottom();
    let url = null;
    const attempt = async () => {
      try {
        p.state('Envoi…', 0.15);
        if (!url) {
          const fd = new FormData();
          fd.append('image', await shrinkImage(file, 2048, 0.9), 'photo.jpg');
          p.state('Envoi…', 0.5);
          url = (await api.post('/api/media', fd)).url;
        }
        p.state('Envoi…', 0.9);
        const res = await post({ image: url, ratio: ratio || undefined, replyTo: replyTo || undefined });
        p.el.remove();
        URL.revokeObjectURL(local);
        done(res);
      } catch (err) {
        p.failed(err.status === 0 ? 'Connexion perdue' : err.message || 'Envoi impossible', attempt);
      }
    };
    attempt();
    return true;
  }
  return { sendVideo, sendPhoto };
}

export async function messagesView(ctx) {
  const username = ctx.params.username || null;
  const groupId = ctx.params.id ? Number.parseInt(ctx.params.id, 10) || null : null;
  ctx.title = 'Messages — AURUM';
  const listHost = h('div', { class: 'dm-list' }, spinner());
  const newBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Nouveau message', onclick: newChat }, icon('pen'));
  const stories = storiesBar();
  ctx.onCleanup(() => stories.destroy?.());
  const side = h('aside', { class: 'dm-side' }, h('header', { class: 'page-head' }, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Retour', onclick: () => navigate('/boite') }, icon('back')), h('h1', null, 'Messages'), newBtn), stories, listHost);
  const threadHost = h('section', { class: 'dm-thread' });
  const root = h('div', { class: `dm${username || groupId ? ' has-thread' : ''}` }, side, threadHost);

  // Conversations et groupes, du plus récent au plus ancien (« Tout le monde » 🗺️ en tête)
  async function loadList() {
    try {
      const d = await api.get('/api/conversations');
      const rows = chatRows(d, { username, groupId });
      const alone = !d.conversations.length && (d.groups || []).every((g) => g.everyone);
      listHost.replaceChildren(...rows, ...(alone ? [emptyState('send', 'Aucune conversation', 'Écris à quelqu’un ou crée un groupe pour commencer.')] : []));
    } catch (err) {
      listHost.replaceChildren(emptyState('alert', 'Messages indisponibles', err.message));
    }
  }
  loadList();
  const reloadList = debounce(loadList, 400);

  ctx.onCleanup(fastPoll());
  if (groupId) {
    const offs = ['rt:gmessage', 'rt:gchange'].map((ev) => store.on(ev, reloadList));
    ctx.onCleanup(() => offs.forEach((fn) => fn()));
    await groupThread(ctx, threadHost, groupId, { loadList });
    return root;
  }
  if (!username) {
    threadHost.append(emptyState('send', 'Tes messages', 'Choisis une conversation, ou écris à quelqu’un.', h('button', { type: 'button', class: 'btn btn-primary', onclick: () => newBtn.click() }, 'Nouveau message')));
    const offs = ['rt:message', 'rt:gmessage', 'rt:gchange'].map((ev) => store.on(ev, reloadList));
    ctx.onCleanup(() => offs.forEach((fn) => fn()));
    return root;
  }

  // Discussion. Lue d'avance (js/prefetch.js) : elle s'affiche aussitôt, et le serveur est prévenu
  // de son ouverture juste après (messages marqués comme lus, flamme du moment, félicitations,
  // messages arrivés entre-temps). Sinon on l'attend.
  let data = keptThread(username);
  let opened = !data;
  if (!data) {
    try {
      data = await api.get(`/api/conversations/${enc(username)}`);
    } catch (err) {
      threadHost.append(emptyState('user', 'Conversation impossible', err.message));
      return root;
    }
  }
  ctx.onCleanup(releaseDmVideos);
  const other = data.user;
  const meId = store.user.id;
  // Sur téléphone, la discussion occupe tout l'écran (sans la barre d'onglets)
  document.body.classList.add('in-chat');
  ctx.onCleanup(() => document.body.classList.remove('in-chat'));
  ctx.title = `${other.displayName} — Messages`;
  const scroller = h('div', { class: 'dm-scroll' });
  const msgs = h('div', { class: 'dm-msgs' });
  const seenEl = h('div', { class: 'dm-seen', hidden: true }, 'Vu');
  const typing = h('div', { class: 'dm-typing', hidden: true }, avatar(other, 'xs'), h('span', { class: 'dots' }, h('i'), h('i'), h('i')));
  // Début de la conversation : la personne, ses abonnés, votre relation
  const relation = other.isFollowing && other.followsMe ? 'Vous vous suivez mutuellement' : other.followsMe ? 'Te suit' : other.isFollowing ? 'Tu suis ce compte' : null;
  const intro = h('div', { class: 'dm-intro', hidden: data.hasMore },
    avatar(other, 'xl'),
    h('b', null, other.displayName, other.verified ? verifiedMark() : null),
    h('small', null, `@${other.username}${other.followers !== undefined ? ` · ${short(other.followers)} abonné${other.followers > 1 ? 's' : ''}` : ''}`),
    relation ? h('small', { class: 'dm-intro-rel' }, relation) : null,
    h('a', { href: `/@${enc(other.username)}`, class: 'btn btn-ghost btn-sm' }, 'Voir le profil'));
  scroller.append(intro, msgs, seenEl, typing);
  let lastDay = '';
  let lastId = 0;
  let firstId = null;
  let seenUpTo = data.seenUpTo;
  let syncAt = data.now || Date.now(); // repère du serveur : messages modifiés depuis (relecture régulière)
  const act = {};
  const appendMsg = (m) => {
    if (msgs.querySelector(`[data-id="${m.id}"]`)) return;
    const day = dayLabel(m.createdAt);
    if (day !== lastDay) {
      msgs.append(h('div', { class: 'dm-day' }, day));
      lastDay = day;
    }
    msgs.append(bubble(m, meId, other, act));
    lastId = Math.max(lastId, m.id);
  };
  // Page plus ancienne : on reconstruit depuis le début (séparateurs de jour justes)
  let older = [];
  const prependOlder = (list) => {
    const known = [...msgs.querySelectorAll('.dm-msg')].map((el) => el.__msg).filter(Boolean);
    older = [...list, ...known];
    msgs.replaceChildren();
    lastDay = '';
    for (const m of older) appendMsg(m);
  };
  // « Vu » : seulement si le dernier message du fil est le mien et qu'il a été lu
  const paintSeen = () => {
    const last = [...msgs.querySelectorAll('.dm-msg')].pop();
    seenEl.hidden = !last || !last.classList.contains('mine') || Number(last.dataset.id) > seenUpTo;
  };
  // Message modifié (réaction, retrait pour tous) : sa bulle est refaite sur place
  const replaceMsg = (m) => {
    const el = msgs.querySelector(`.dm-msg[data-id="${m.id}"]`);
    if (!el) return;
    el.replaceWith(bubble(m, meId, other, act));
    if (m.deleted) {
      for (const q of msgs.querySelectorAll(`.dm-quote[data-q="${m.id}"] span`)) q.textContent = 'Message retiré';
      if (replyingTo?.id === m.id) setReply(null);
    }
  };
  for (const m of data.messages) appendMsg(m);
  firstId = data.messages[0]?.id || null;
  paintSeen();
  const toBottom = () => requestAnimationFrame(() => (scroller.scrollTop = scroller.scrollHeight));
  toBottom();

  // Plus anciens : en remontant
  let more = data.hasMore;
  scroller.addEventListener('scroll', async () => {
    if (scroller.scrollTop > 60 || !more || !firstId) return;
    more = false;
    const h0 = scroller.scrollHeight;
    const d = await api.get(`/api/conversations/${enc(username)}?before=${firstId}`).catch(() => null);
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

  // Saisie
  const input = h('textarea', { class: 'dm-input', rows: 1, maxlength: 2000, placeholder: 'Message…', 'aria-label': 'Message' });
  autosize(input);
  const send = h('button', { type: 'submit', class: 'dm-send', 'aria-label': 'Envoyer', disabled: true, onpointerdown: (e) => e.preventDefault() }, icon('send'));
  const emojis = h('div', { class: 'dm-emojis', hidden: true }, ['😂', '😍', '🔥', '👍', '🙏', '😮', '😢', '🥳', '❤️', '👀', '💯', '✨'].map((e) => h('button', { type: 'button', onclick: () => { input.value += e; input.dispatchEvent(new Event('input')); input.focus(); } }, e)));
  const emojiBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Émojis', onclick: () => emojis.toggleAttribute('hidden') }, icon('smile'));
  // Réponse à un message précis : rappel au-dessus de la saisie
  let replyingTo = null;
  const replyBar = h('div', { class: 'dm-replying', hidden: true });
  function setReply(m) {
    replyingTo = m;
    replyBar.hidden = !m;
    if (!m) return replyBar.replaceChildren();
    const whoR = m.senderId === meId ? 'toi-même' : other.displayName.split(' ')[0];
    const snippet = m.video ? '🎥 Vidéo' : m.image ? '📷 Photo' : m.body || 'Publication partagée';
    replyBar.replaceChildren(
      h('span', { class: 'dm-replying-text' }, h('small', null, `Réponse à ${whoR}`), h('b', null, snippet)),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Annuler la réponse', onclick: () => setReply(null) }, icon('x', 'icon-sm')),
    );
    input.focus();
  }
  // Photo : choisie dans la galerie ou prise sur le moment, envoyée en bonne qualité
  const photoInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const photoBtn = h('button', { type: 'button', class: 'icon-btn dm-photo-btn', 'aria-label': 'Envoyer une photo', title: 'Envoyer une photo', onclick: () => photoInput.click() }, icon('photo'));
  photoInput.addEventListener('change', () => {
    const files = [...(photoInput.files || [])].slice(0, 6);
    photoInput.value = '';
    for (const f of files) sendPhoto(f);
  });
  // Vidéo : filmer ou choisir dans la galerie (le téléphone propose les deux), envoyée telle quelle
  const fileInput = h('input', { type: 'file', accept: 'video/*', hidden: true });
  const videoBtn = h('button', { type: 'button', class: 'icon-btn dm-video-btn', 'aria-label': 'Envoyer une vidéo', title: 'Envoyer une vidéo', onclick: () => fileInput.click() }, icon('camera'));
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) sendVideo(file);
  });
  let typingSent = 0;
  input.addEventListener('input', () => {
    send.disabled = !input.value.trim();
    if (input.value && Date.now() - typingSent > 3000) {
      typingSent = Date.now();
      api.post(`/api/conversations/${enc(username)}/typing`).catch(() => {});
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
      if (!body) return;
      send.disabled = true;
      try {
        const { message, streak, celebration } = await api.post(`/api/conversations/${enc(username)}`, { body, replyTo: replyingTo?.id || undefined });
        updateStreak(streak, celebration);
        setReply(null);
        input.value = '';
        input.dispatchEvent(new Event('input'));
        emojis.hidden = true;
        appendMsg(message);
        paintSeen();
        toBottom();
        loadList();
      } catch (err) {
        toast(err.message, 'error');
        send.disabled = false;
      }
      input.focus();
    },
  }, videoBtn, photoBtn, emojiBtn, input, send, fileInput, photoInput);

  const blockedByMe = data.blockedByMe ?? data.blocked;
  const blocked = data.blocked || data.refused;
  const optBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Options' }, icon('moreH'));
  optBtn.addEventListener('click', () => {
    const item = (ic, label, fn, danger) => h('button', { type: 'button', class: `opt-item${danger ? ' danger' : ''}`, onclick: () => { closeSheet(); fn(); } }, h('span', { class: 'opt-ic' }, icon(ic)), label);
    openSheet({ title: other.displayName, body: h('div', { class: 'opt-list' },
      item('user', 'Voir le profil', () => navigate(`/@${enc(other.username)}`)),
      item('flag', 'Signaler', () => reportDialog('user', other.id, 'Signaler ce compte'), true),
      item('ban', blockedByMe ? 'Débloquer' : 'Bloquer', async () => {
        if (!blockedByMe && !(await confirmDialog(`Bloquer ${other.displayName} ?`, 'Ce compte ne pourra plus voir tes vidéos, te suivre, te commenter ni t’écrire. Cette personne ne sera pas prévenue.', 'Bloquer'))) return;
        try {
          if (blockedByMe) await api.del(`/api/users/${enc(other.username)}/block`);
          else await api.post(`/api/users/${enc(other.username)}/block`);
          toast(blockedByMe ? `${other.displayName} est débloqué` : `${other.displayName} est bloqué`);
          navigate(`/messages/${enc(other.username)}`, { replace: true });
        } catch (err) {
          toast(err.message, 'error');
        }
      }, true),
    ) });
  });
  // Vidéos et photos : bulle d'attente, envoi, reprise en cas d'échec (voir mediaSender)
  const media = mediaSender({
    msgs,
    toBottom,
    post: (fields) => api.post(`/api/conversations/${enc(username)}`, fields),
    done: ({ message, streak, celebration }) => {
      appendMsg(message);
      paintSeen();
      toBottom();
      loadList();
      updateStreak(streak, celebration);
    },
  });
  function sendVideo(file) {
    if (media.sendVideo(file, replyingTo?.id || null)) setReply(null);
  }
  function sendPhoto(file) {
    if (media.sendPhoto(file, replyingTo?.id || null)) setReply(null);
  }

  // Actions sur un message : réagir, répondre, copier, retirer pour tous, signaler
  const itemBtn = (ic, label, fn, danger) => h('button', { type: 'button', class: `opt-item${danger ? ' danger' : ''}`, onclick: () => { closeSheet(); fn(); } }, h('span', { class: 'opt-ic' }, icon(ic)), label);
  act.reply = (m) => {
    if (blocked) return;
    setReply(m);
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
    if (blocked || m.deleted) return;
    const mineNow = m.reactions?.find((r) => r.userId === meId)?.emoji;
    if (only && mineNow === emoji) return; // double toucher : ajoute ❤️, ne le retire pas
    try {
      const { message } = mineNow === emoji ? await api.del(`/api/messages/${m.id}/react`) : await api.post(`/api/messages/${m.id}/react`, { emoji });
      replaceMsg(message);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  act.menu = (m) => {
    if (m.deleted) return;
    const mine = m.senderId === meId;
    const current = m.reactions?.find((r) => r.userId === meId)?.emoji;
    const picker = blocked ? null : h('div', { class: 'dm-react-pick', role: 'group', 'aria-label': 'Réagir' }, REACTIONS.map((e) => h('button', { type: 'button', class: e === current ? 'on' : '', 'aria-label': e === current ? `Retirer ${e}` : `Réagir ${e}`, onclick: () => { closeSheet(); act.react(m, e); } }, e)));
    const items = [
      blocked ? null : itemBtn('undo', 'Répondre', () => act.reply(m)),
      m.body ? itemBtn('copy', 'Copier le texte', () => copyWithToast(m.body, 'Texte copié')) : null,
      mine
        ? itemBtn('trash', 'Retirer pour tout le monde', async () => {
            if (!(await confirmDialog('Retirer ce message ?', `Il disparaît aussi chez ${other.displayName}. Il restera la mention « Message retiré ».`, 'Retirer'))) return;
            try {
              const { message } = await api.del(`/api/messages/${m.id}`);
              replaceMsg(message);
              loadList();
            } catch (err) {
              toast(err.message, 'error');
            }
          }, true)
        : itemBtn('flag', 'Signaler', () => reportDialog('message', m.id, 'Signaler le message'), true),
    ].filter(Boolean);
    openSheet({ title: mine ? 'Ton message' : `Message de ${other.displayName.split(' ')[0]}`, body: h('div', { class: 'dm-actions' }, picker, h('div', { class: 'opt-list' }, items)) });
  };

  const name = other.displayName.split(' ')[0];
  const openFlame = () => openSheet({ title: 'Votre flamme', body: flameSheet(data.streak, name) });
  const hhmm = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  // Un mot sous l'en-tête (un toucher ouvre « Votre flamme ») : flamme à rallumer, qui s'éteint ce
  // soir, réponse éclair possible, vidéo reçue, journée boostée, prochain palier
  const hintFor = (st) => {
    if (blocked || !st) return null;
    const line = (text, kind = '') => h('div', { class: `dm-streak-hint${kind ? ` ${kind}` : ''}`, role: 'button', tabindex: 0, onclick: openFlame, onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), openFlame()) }, text);
    if (st.gone && !st.boosted) {
      if (st.videoMine && !st.videoThem) return line(`🕯️ Ta vidéo est partie : la flamme se rallume dès que ${name} t’en envoie une.`, 'boost');
      return line(`🕯️ Votre flamme ${st.gone.level.emoji} ${st.gone.flames} s’est éteinte hier. Rallumez-la avant minuit : une vidéo chacun.`, 'out');
    }
    if (st.atRisk && !st.mine) return line(`⏳ Votre flamme ${st.level.emoji} ${st.flames} s’éteint ce soir si personne n’écrit.`);
    if (st.quickUntil && st.quickUntil > Date.now()) return line(`⚡ Réponse éclair : réponds en vidéo avant ${hhmm(st.quickUntil)}, c’est +1 🔥`, 'boost');
    if (st.videoThem && !st.videoMine) return line(`🎥 ${name} t’a envoyé une vidéo : réponds en vidéo, la journée compte double.`, 'boost');
    if (st.boosted) return line(`⚡ Flamme boostée : aujourd’hui compte double${st.quick ? ' · réponse éclair +1' : ''}.`, 'boost');
    if (st.videoMine && !st.videoThem) return line(`🎥 Flamme boostée dès que ${name} te répond en vidéo.`, 'soft');
    if (st.flames >= 2 && st.next) return line(`🎥 Une vidéo chacun aujourd’hui compte double · encore ${st.next.left} pour ${st.next.emoji} ${st.next.name}`, 'soft');
    return null;
  };
  const hintHost = h('div', { class: 'dm-hint-host' });
  let hintTimer = 0;
  const paintHint = () => {
    hintHost.replaceChildren(...[hintFor(data.streak)].filter(Boolean));
    clearTimeout(hintTimer);
    const until = data.streak?.quickUntil;
    if (until && until > Date.now()) hintTimer = setTimeout(paintHint, until - Date.now() + 500); // fin de la réponse éclair
  };
  ctx.onCleanup(() => clearTimeout(hintTimer));
  const updateStreak = (st, celebration = null) => {
    if (st === undefined) return;
    const was = data.streak;
    data.streak = st;
    paintWho();
    paintHint();
    if (celebration) showCelebration(celebration, name);
    else if (st?.boosted && !was?.boosted && st.level) toast(`⚡ Flamme boostée ! ${st.level.emoji} ${st.flames}`);
  };
  const who = h('a', { href: `/@${enc(other.username)}`, class: 'dm-who' });
  const paintWho = () => who.replaceChildren(avatar(other, 'sm', { presence: true }), h('span', null, h('b', null, other.displayName, other.verified ? verifiedMark() : null, streakChip(data.streak, { onOpen: openFlame })), h('small', null, other.online ? 'En ligne' : `@${other.username}`)));
  paintWho();
  const showTyping = () => {
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    typing.hidden = false;
    if (atBottom) toBottom();
    clearTimeout(typing._t);
    typing._t = setTimeout(() => (typing.hidden = true), isPolling() && !pushing() ? 6500 : 4000);
  };
  // Flamme en danger, boostée, ou à booster en vidéo : un mot sous l'en-tête ; félicitations à l'ouverture
  paintHint();
  if (data.celebration) setTimeout(() => showCelebration(data.celebration, name), 350);
  threadHost.append(
    h('header', { class: 'dm-head' }, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Retour', onclick: () => navigate('/messages') }, icon('back')), who, optBtn),
    hintHost,
    scroller,
    blocked ? h('p', { class: 'dm-blocked' }, blockedByMe ? 'Tu as bloqué ce compte. Débloque-le (menu ⋯) pour vous écrire.' : data.blocked ? 'Tu ne peux pas répondre à cette conversation.' : data.refused) : h('div', { class: 'dm-compose' }, replyBar, emojis, form),
  );

  // Temps réel : messages, « Vu », « écrit… » ; sur Vercel, relecture toutes les 3 secondes
  const fetchNew = async () => {
    const opening = !opened;
    const d = await api.get(`/api/conversations/${enc(username)}?after=${lastId}&since=${syncAt}${opening ? '&open=1' : ''}`).catch(() => null);
    if (!d) {
      // Ouverture pas encore signalée (réseau) : nouvel essai sans attendre le prochain message
      if (opening && (!isPolling() || pushing()) && root.isConnected) setTimeout(() => !opened && root.isConnected && fetchNew(), 4000);
      return;
    }
    if (opening) {
      opened = true;
      // Copie de cette discussion et liste des conversations (pastille « non lu ») : périmées ; la
      // liste est relue aussitôt (retour à la boîte sans attente)
      forget((key) => key === '/api/conversations' || key === `/api/conversations/${enc(username)}`);
      preload('/api/conversations').catch(() => {});
    }
    if (d.now) syncAt = d.now;
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    for (const m of d.messages) appendMsg(m);
    for (const m of d.changed || []) replaceMsg(m);
    // Un message de l'autre personne arrive dans la conversation ouverte : petite bulle sonore
    if (d.messages.some((m) => m.senderId === other.id)) playNotifSound('soft');
    seenUpTo = d.seenUpTo;
    const seenWas = seenEl.hidden;
    paintSeen();
    updateStreak(d.streak, d.celebration); // nouveaux messages : la flamme a pu changer (vidéo reçue…)
    if ((d.messages.length || seenEl.hidden !== seenWas) && atBottom) toBottom();
    if (d.messages.length) typing.hidden = true;
    else if (d.typing) showTyping();
    if (d.user && Boolean(d.user.online) !== Boolean(other.online)) {
      other.online = d.user.online;
      paintWho();
    }
  };
  const offs = [
    store.on('rt:message', ({ message }) => {
      // Sans détail (rafraîchissement régulier) : on relit la discussion par précaution
      if (!message || message.senderId === other.id || message.recipientId === other.id) fetchNew();
      loadList();
    }),
    store.on('rt:msgupdate', ({ message }) => {
      if (message && (message.senderId === other.id || message.recipientId === other.id)) {
        replaceMsg(message);
        if (message.deleted) loadList();
      }
    }),
    store.on('rt:read', ({ by }) => {
      if (by !== other.id) return;
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
      seenUpTo = lastId;
      paintSeen();
      if (atBottom) toBottom();
    }),
    store.on('rt:typing', ({ from }) => {
      if (from === other.id) showTyping();
    }),
    store.on('rt:gmessage', reloadList),
    store.on('rt:gchange', reloadList),
    // Évènements instantanés (Ably) qui reprennent : la discussion est relue aussitôt
    store.on('rt:push', (up) => {
      if (up) fetchNew();
      loop();
    }),
  ];
  // Sur Vercel, relecture toutes les 3 secondes ; toutes les 20 s quand Ably envoie les évènements
  let poll = 0;
  let left = false;
  const loop = () => {
    clearTimeout(poll);
    if (left || !isPolling()) return;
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
  setTimeout(() => input.focus(), 100);
  return root;
}

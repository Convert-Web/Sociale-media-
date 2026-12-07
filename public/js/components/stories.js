// Stories 24 h : rangée de bulles (Boîte de réception, Messages), lecteur plein écran (barres de
// progression, toucher à gauche / à droite, maintenir pour mettre en pause, glisser vers le bas pour
// fermer), réponses et réactions envoyées en message, « j'aime », liste des vues pour l'auteur,
// création d'une story (photo, vidéo ou texte sur fond de couleur).
import { api, enc } from '../api.js';
import { store } from '../store.js';
import { navigate, openLayer } from '../router.js';
import { h, icon, avatar, timeAgo, toast, confirmDialog, shrinkImage, verifiedMark, emptyState, spinner } from '../dom.js';
import { openSheet, closeSheet } from './sheet.js';
import { readVideoInfo, uploadVideo, isVideoFile, noSave, sound } from './video.js';
import { holdUpload } from './uploads.js';

const PHOTO_MS = 5000;
const MAX_VIDEO_S = 60;
const QUICK = ['😂', '😮', '😍', '😢', '👏', '🔥'];
const firstName = (u) => String(u?.displayName || u?.username || '').split(' ')[0];
const changed = () => store.emit('stories:changed');

// Anneau autour d'une photo de profil : dégradé (à voir) ou gris (déjà vues)
export function storyRing(el, state) {
  return h('span', { class: `story-ring ${state === 'new' ? 'new' : 'seen'}` }, el);
}

// ---------------------------------------------------------------------------
// Rangée des stories
// ---------------------------------------------------------------------------
export function storiesBar() {
  const row = h('div', { class: 'stories-row' });
  const bar = h('section', { class: 'stories-bar', 'aria-label': 'Stories' }, row);
  let groups = [];
  const me = store.user;

  const bubble = (g, i) => {
    const label = g.mine ? 'Ta story' : firstName(g.user);
    const ring = storyRing(avatar(g.user, 'lg'), g.allViewed ? 'seen' : 'new');
    return h(
      'button',
      {
        type: 'button',
        class: `story-bubble${g.allViewed ? ' seen' : ''}`,
        'aria-label': g.mine ? 'Voir ta story' : `Story de ${g.user.displayName}${g.allViewed ? ' (vue)' : ''}`,
        onclick: () => openViewer(groups, i, { onClose: load }),
      },
      ring,
      h('small', null, label),
    );
  };
  const paint = () => {
    const mineIdx = groups.findIndex((g) => g.mine);
    const add = h(
      'button',
      { type: 'button', class: 'story-bubble add', 'aria-label': 'Ajouter une story', onclick: () => openComposer() },
      h('span', { class: 'story-add' }, avatar(me, 'lg'), h('span', { class: 'story-plus', 'aria-hidden': 'true' }, icon('plus'))),
      h('small', null, mineIdx >= 0 ? 'Ajouter' : 'Ta story'),
    );
    const list = groups.map((g, i) => bubble(g, i));
    // Ses propres stories juste après « Ajouter »
    row.replaceChildren(add, ...list);
  };
  async function load() {
    try {
      ({ groups } = await api.get('/api/stories'));
      paint();
    } catch {
      /* la rangée reste telle quelle */
    }
  }
  paint();
  load();
  const off = store.on('stories:changed', load);
  bar.destroy = off;
  return bar;
}

// Stories d'un seul compte (anneau du profil, miniature d'une réponse) ; startId : story à ouvrir
export async function openUserStories(username, { startId = null, onClose = null } = {}) {
  try {
    const { groups } = await api.get(`/api/stories?user=${enc(username)}`);
    if (!groups.length) return toast('Cette story n’est plus disponible.', 'error');
    const at = startId ? Math.max(0, groups[0].stories.findIndex((s) => s.id === startId)) : null;
    openViewer(groups, 0, { onClose, startAt: at });
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Lecteur plein écran
// ---------------------------------------------------------------------------
let activeViewer = null;
let activeComposer = null;

export function openViewer(groups, groupIndex = 0, { onClose = null, startAt = null } = {}) {
  if (!groups.length) return;
  activeViewer?.close(); // lecteur déjà ouvert : fermé proprement (écouteurs, bouton retour)
  document.querySelector('.sv')?.remove();
  let gi = groupIndex;
  // Première story non vue du compte (sinon la première)
  const firstUnseen = (g) => Math.max(0, g.stories.findIndex((s) => !s.viewed));
  let si = startAt ?? firstUnseen(groups[gi]);
  let elapsed = 0; // ms écoulées sur une photo
  let last = 0;
  let raf = 0;
  let held = false;
  let typing = false;
  let sheetOpen = false;
  let closed = false;
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const video = noSave(h('video', { class: 'sv-video', playsinline: true, 'webkit-playsinline': '', preload: 'auto' }));
  video.playsInline = true;
  const img = h('img', { class: 'sv-img', alt: '', draggable: 'false' });
  const media = h('div', { class: 'sv-media' });
  const bars = h('div', { class: 'sv-bars' });
  const who = h('a', { class: 'sv-who' });
  const soundBtn = h('button', { type: 'button', class: 'sv-btn', hidden: true });
  const moreBtn = h('button', { type: 'button', class: 'sv-btn', 'aria-label': 'Options de la story', hidden: true }, icon('moreH'));
  const closeBtn = h('button', { type: 'button', class: 'sv-btn', 'aria-label': 'Fermer les stories' }, icon('x'));
  const caption = h('p', { class: 'sv-caption', hidden: true });
  const prevZone = h('button', { type: 'button', class: 'sv-zone prev', 'aria-label': 'Story précédente' });
  const nextZone = h('button', { type: 'button', class: 'sv-zone next', 'aria-label': 'Story suivante' });
  const foot = h('div', { class: 'sv-foot' });
  const stage = h('div', { class: 'sv-stage' }, media, prevZone, nextZone, h('div', { class: 'sv-top' }, bars, h('div', { class: 'sv-head' }, who, soundBtn, moreBtn, closeBtn)), caption, foot);
  const root = h('div', { class: 'sv', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Stories' }, stage);

  const group = () => groups[gi];
  const story = () => group().stories[si];
  const paused = () => held || typing || sheetOpen || document.hidden;

  let leave = null;
  function close() {
    if (closed) return;
    closed = true;
    leave?.();
    cancelAnimationFrame(raf);
    video.pause();
    video.removeAttribute('src');
    video.load();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisibility);
    root.classList.add('out');
    setTimeout(() => root.remove(), 200);
    document.body.style.overflow = prevOverflow;
    onClose?.();
  }

  // Son : le choix de l'application ; refusé par le navigateur (pas de toucher) : muet, bouton visible
  const paintSound = () => {
    soundBtn.hidden = !story()?.video;
    soundBtn.replaceChildren(icon(video.muted ? 'mute' : 'sound'));
    soundBtn.setAttribute('aria-label', video.muted ? 'Activer le son' : 'Couper le son');
  };
  soundBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    sound.set(!video.muted);
    if (video.paused && !paused()) video.play().catch(() => {});
    paintSound();
  });

  function paintBars() {
    bars.replaceChildren(...group().stories.map((_, i) => h('i', null, h('b', { style: { transform: `scaleX(${i < si ? 1 : 0})` } }))));
  }
  const setProgress = (r) => {
    const b = bars.children[si]?.firstChild;
    if (b) b.style.transform = `scaleX(${Math.max(0, Math.min(1, r))})`;
  };

  function paintFoot() {
    const s = story();
    const g = group();
    if (g.mine) {
      const views = h('button', { type: 'button', class: 'sv-views', onclick: () => showViewers(s) }, icon('eye', 'icon-sm'), h('b', null, String(s.views || 0)), h('span', null, s.views > 1 ? ' vues' : ' vue'), s.likes ? h('span', { class: 'sv-likes' }, ' · ', icon('heart', 'icon-xs'), ` ${s.likes}`) : null);
      const add = h('button', { type: 'button', class: 'sv-add', onclick: () => { close(); openComposer(); } }, icon('plus', 'icon-sm'), 'Ajouter');
      foot.replaceChildren(h('div', { class: 'sv-own' }, views, add));
      return;
    }
    const input = h('input', { class: 'sv-input', type: 'text', maxlength: 500, placeholder: `Répondre à ${firstName(g.user)}…`, 'aria-label': `Répondre à ${g.user.displayName}`, enterkeyhint: 'send' });
    const sendBtn = h('button', { type: 'submit', class: 'sv-send', 'aria-label': 'Envoyer', hidden: true }, icon('send'));
    const like = h('button', { type: 'button', class: `sv-like${s.liked ? ' on' : ''}`, 'aria-pressed': String(Boolean(s.liked)), 'aria-label': s.liked ? 'Je n’aime plus' : 'J’aime' }, icon(s.liked ? 'heartFillPink' : 'heart'));
    const quick = h('div', { class: 'sv-quick', hidden: true }, QUICK.map((e) => h('button', { type: 'button', 'aria-label': `Réagir ${e}`, onpointerdown: (ev) => ev.preventDefault(), onclick: () => reply(e, true) }, e)));
    like.addEventListener('click', async () => {
      const on = !s.liked;
      s.liked = on;
      like.classList.toggle('on', on);
      like.setAttribute('aria-pressed', String(on));
      like.setAttribute('aria-label', on ? 'Je n’aime plus' : 'J’aime');
      like.replaceChildren(icon(on ? 'heartFillPink' : 'heart'));
      if (on) like.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.3)' }, { transform: 'scale(1)' }], { duration: 260 });
      try {
        if (on) await api.post(`/api/stories/${s.id}/like`);
        else await api.del(`/api/stories/${s.id}/like`);
      } catch (err) {
        s.liked = !on;
        toast(err.message, 'error');
      }
    });
    input.addEventListener('focus', () => {
      typing = true;
      quick.hidden = false;
      root.classList.add('typing');
    });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (document.activeElement === input) return;
        typing = false;
        quick.hidden = true;
        root.classList.remove('typing');
        last = performance.now();
        if (s.video && !paused()) video.play().catch(() => {});
      }, 120);
    });
    input.addEventListener('input', () => (sendBtn.hidden = !input.value.trim()));
    let sending = false;
    async function reply(text, isReaction = false) {
      const body = String(text || '').trim();
      if (!body || sending) return;
      sending = true;
      try {
        const r = await api.post(`/api/stories/${s.id}/reply`, { body });
        input.value = '';
        sendBtn.hidden = true;
        input.blur();
        if (isReaction) burst(body);
        toast(`${isReaction ? 'Réaction envoyée' : 'Message envoyé'} à ${firstName(r.to || g.user)}`);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        sending = false;
      }
    }
    const form = h('form', { class: 'sv-reply', onsubmit: (e) => { e.preventDefault(); reply(input.value); } }, input, sendBtn);
    foot.replaceChildren(quick, h('div', { class: 'sv-bar' }, form, like));
  }

  // Grande réaction qui monte au milieu de l'écran
  function burst(emoji) {
    const el = h('span', { class: 'sv-burst', 'aria-hidden': 'true' }, emoji);
    stage.append(el);
    setTimeout(() => el.remove(), 900);
  }

  async function showViewers(s) {
    sheetOpen = true;
    video.pause();
    const list = h('div', { class: 'sv-viewers' }, spinner());
    openSheet({
      title: s.views ? `${s.views} vue${s.views > 1 ? 's' : ''}` : 'Vues',
      body: list,
      onClose: () => {
        sheetOpen = false;
        last = performance.now();
        if (story()?.video && !closed) video.play().catch(() => {});
      },
    });
    try {
      const { users } = await api.get(`/api/stories/${s.id}/viewers`);
      list.replaceChildren(...(users.length
        ? users.map((u) => h('a', { href: `/@${enc(u.username)}`, class: 'sv-viewer', onclick: () => { closeSheet(); close(); } }, avatar(u, 'md'), h('span', null, h('b', null, u.displayName, u.verified ? verifiedMark() : null), h('small', null, timeAgo(u.viewedAt))), u.liked ? h('span', { class: 'sv-viewer-like', 'aria-label': 'A aimé' }, icon('heartFillPink')) : null))
        : [emptyState('eye', 'Personne pour l’instant', 'Les personnes qui regardent ta story apparaîtront ici.')]));
    } catch (err) {
      list.replaceChildren(emptyState('alert', 'Liste indisponible', err.message));
    }
  }

  moreBtn.addEventListener('click', async () => {
    const s = story();
    sheetOpen = true;
    video.pause();
    const resume = () => {
      sheetOpen = false;
      last = performance.now();
      if (story()?.video && !closed) video.play().catch(() => {});
    };
    openSheet({
      title: 'Ta story',
      onClose: resume,
      body: h('div', { class: 'opt-list' },
        h('button', { type: 'button', class: 'opt-item', onclick: () => { closeSheet(); showViewers(s); } }, h('span', { class: 'opt-ic' }, icon('eye')), 'Voir qui l’a regardée'),
        h('button', {
          type: 'button',
          class: 'opt-item danger',
          onclick: async () => {
            closeSheet();
            sheetOpen = true;
            if (!(await confirmDialog('Supprimer cette story ?', 'Elle disparaît tout de suite pour tout le monde.', 'Supprimer'))) return resume();
            try {
              await api.del(`/api/stories/${s.id}`);
              toast('Story supprimée');
              group().stories.splice(si, 1);
              changed();
              sheetOpen = false;
              if (!group().stories.length) {
                groups.splice(gi, 1);
                if (gi >= groups.length) return close();
                si = firstUnseen(group());
              } else if (si >= group().stories.length) {
                si = group().stories.length - 1;
              }
              show();
            } catch (err) {
              toast(err.message, 'error');
              resume();
            }
          },
        }, h('span', { class: 'opt-ic' }, icon('trash')), 'Supprimer la story'),
      ),
    });
  });

  function show() {
    const g = group();
    const s = story();
    if (!s) return close();
    elapsed = 0;
    last = performance.now();
    root.setAttribute('aria-label', `Stories de ${g.user.displayName}`);
    who.href = `/@${g.user.username}`;
    who.onclick = (e) => {
      e.preventDefault();
      close();
      navigate(`/@${enc(g.user.username)}`);
    };
    who.replaceChildren(avatar(g.user, 'sm'), h('b', null, g.mine ? 'Ta story' : g.user.displayName, !g.mine && g.user.verified ? verifiedMark() : null), h('small', null, timeAgo(s.createdAt)));
    moreBtn.hidden = !g.mine;
    caption.hidden = !s.caption;
    caption.textContent = s.caption || '';
    paintBars();
    paintFoot();
    root.classList.remove('loading');
    if (s.video) {
      img.remove();
      if (!video.isConnected) media.replaceChildren(video);
      root.classList.add('loading');
      video.poster = s.media || '';
      video.src = s.video.url;
      video.muted = !sound.get();
      video.currentTime = 0;
      const p = video.play();
      p?.catch?.(() => {
        // Son refusé sans toucher : on relance en muet (le bouton du son reste proposé)
        if (closed || story() !== s) return;
        video.muted = true;
        paintSound();
        video.play().catch(() => {});
      });
    } else {
      video.pause();
      video.removeAttribute('src');
      video.remove();
      img.src = s.media;
      if (!img.isConnected) media.replaceChildren(img);
      if (!img.complete) root.classList.add('loading');
    }
    paintSound();
    // Vue (une seule fois, pas pour ses propres stories)
    if (!g.mine && !s.viewed) {
      s.viewed = true;
      g.allViewed = g.stories.every((x) => x.viewed);
      api.post(`/api/stories/${s.id}/view`).catch(() => {});
    }
    // Story suivante préparée (photo)
    const nx = g.stories[si + 1] || groups[gi + 1]?.stories[firstUnseen(groups[gi + 1])];
    if (nx && !nx.video && nx.media) new Image().src = nx.media;
  }
  img.addEventListener('load', () => root.classList.remove('loading'));
  img.addEventListener('error', () => root.classList.remove('loading'));
  video.addEventListener('playing', () => root.classList.remove('loading'));
  video.addEventListener('waiting', () => root.classList.add('loading'));
  video.addEventListener('ended', () => next());
  video.addEventListener('error', () => {
    if (!closed && story()?.video) {
      toast('Cette vidéo ne peut pas être lue.', 'error');
      next();
    }
  });

  function next() {
    if (si < group().stories.length - 1) si += 1;
    else if (gi < groups.length - 1) {
      gi += 1;
      si = firstUnseen(group());
    } else return close();
    show();
  }
  function prev() {
    if (si > 0) si -= 1;
    else if (gi > 0) {
      gi -= 1;
      si = 0;
    } else {
      elapsed = 0;
      if (story().video) video.currentTime = 0;
      return;
    }
    show();
  }
  function jumpGroup(d) {
    const to = gi + d;
    if (to < 0) return;
    if (to >= groups.length) return close();
    gi = to;
    si = firstUnseen(group());
    show();
  }

  // Avancement : photos 5 s ; vidéos selon leur lecture
  function tick(now) {
    if (closed) return;
    const s = story();
    const dt = now - last;
    last = now;
    if (s) {
      if (s.video) {
        if (paused() && !video.paused) video.pause();
        else if (!paused() && video.paused && video.src && !video.ended && video.readyState >= 2) video.play().catch(() => {});
        const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : s.video.duration || 0;
        setProgress(d ? video.currentTime / d : 0);
      } else if (!paused() && !root.classList.contains('loading')) {
        elapsed += dt;
        setProgress(elapsed / PHOTO_MS);
        if (elapsed >= PHOTO_MS) next();
      }
    }
    raf = requestAnimationFrame(tick);
  }

  // Toucher : gauche = précédente, droite = suivante ; maintenir = pause ; glisser vers le bas = fermer ;
  // glisser de côté = compte suivant / précédent
  let start = null;
  let holdTimer = 0;
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.sv-foot, .sv-head button, .sv-who, input')) return;
    start = { x: e.clientX, y: e.clientY, t: Date.now() };
    holdTimer = setTimeout(() => {
      held = true;
      root.classList.add('held');
    }, 220);
  });
  const endPointer = (e, cancelled = false) => {
    clearTimeout(holdTimer);
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const wasHeld = held;
    held = false;
    root.classList.remove('held');
    stage.style.transform = '';
    start = null;
    if (cancelled) return;
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) return close();
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return jumpGroup(dx < 0 ? 1 : -1);
    if (wasHeld) {
      last = performance.now();
      return;
    }
    stage.dataset.tap = '1'; // le clic qui suit est un toucher simple (zones gauche / droite)
  };
  stage.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dy = e.clientY - start.y;
    if (Math.abs(e.clientX - start.x) > 10 || Math.abs(dy) > 10) clearTimeout(holdTimer);
    if (dy > 0 && dy > Math.abs(e.clientX - start.x)) stage.style.transform = `translateY(${dy}px) scale(${Math.max(0.86, 1 - dy / 1400)})`;
  });
  stage.addEventListener('pointerup', (e) => endPointer(e));
  stage.addEventListener('pointercancel', (e) => endPointer(e, true));
  const zoneClick = (fn) => (e) => {
    // Clic au clavier (Entrée) ou toucher simple ; un appui long ou un glissement ne compte pas
    if (e.detail === 0 || stage.dataset.tap === '1') fn();
    delete stage.dataset.tap;
  };
  prevZone.addEventListener('click', zoneClick(prev));
  nextZone.addEventListener('click', zoneClick(next));
  closeBtn.addEventListener('click', close);

  const onKey = (e) => {
    if (e.target.closest?.('input, textarea') || document.querySelector('.sheet-backdrop, .modal-backdrop')) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') next();
    else if (e.key === 'ArrowLeft') prev();
  };
  const onVisibility = () => {
    last = performance.now();
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVisibility);

  document.body.append(root);
  leave = openLayer(close); // bouton retour du téléphone : ferme les stories
  activeViewer = { close };
  show();
  raf = requestAnimationFrame(tick);
  closeBtn.focus({ preventScroll: true });
  return { close };
}

// ---------------------------------------------------------------------------
// Création d'une story : photo, vidéo (60 s au plus) ou texte sur un fond de couleur
// ---------------------------------------------------------------------------
const BACKGROUNDS = [
  { key: 'violet', fill: '#5b3cf0' },
  { key: 'rose', fill: '#e6336f' },
  { key: 'nuit', fill: '#15131c' },
  { key: 'or', fill: '#f2b705', ink: '#15131c' },
  { key: 'menthe', fill: '#0f9d76' },
  { key: 'ciel', fill: '#1a73e8' },
  { key: 'aurum', grad: ['#7b5cff', '#b14dff', '#ff3d7f'] },
];

// Texte dessiné sur une image 1080 × 1920 (lignes coupées entre les mots, taille selon la longueur)
async function renderTextStory(text, bg) {
  const W = 1080;
  const H = 1920;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  if (bg.grad) {
    const lg = g.createLinearGradient(0, 0, W, H);
    bg.grad.forEach((col, i) => lg.addColorStop(i / (bg.grad.length - 1), col));
    g.fillStyle = lg;
  } else {
    g.fillStyle = bg.fill;
  }
  g.fillRect(0, 0, W, H);
  try {
    await document.fonts?.load?.('700 80px "Bricolage Grotesque"');
  } catch {
    /* police de secours */
  }
  const len = text.length;
  const size = len < 30 ? 104 : len < 80 ? 84 : len < 160 ? 68 : 56;
  g.font = `700 ${size}px "Bricolage Grotesque", Inter, -apple-system, sans-serif`;
  g.fillStyle = bg.ink || '#ffffff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const maxW = W - 160;
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const test = line ? `${line} ${word}` : word;
      if (g.measureText(test).width > maxW && line) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }
    lines.push(line);
  }
  const lh = size * 1.22;
  const top = H / 2 - ((lines.length - 1) * lh) / 2;
  lines.slice(0, 22).forEach((l, i) => g.fillText(l, W / 2, top + i * lh));
  const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
  return new File([blob], 'story.jpg', { type: 'image/jpeg' });
}

export function openComposer() {
  if (!store.user) return navigate('/connexion');
  activeComposer?.close();
  document.querySelector('.sc')?.remove();
  const S = { mode: null, file: null, info: null, url: null, bg: BACKGROUNDS[0], busy: false };
  const fileInput = h('input', { type: 'file', accept: 'image/*,video/*', class: 'visually-hidden', tabindex: '-1', 'aria-hidden': 'true' });
  const stage = h('div', { class: 'sc-stage' });
  const tools = h('div', { class: 'sc-tools' });
  const shareBtn = h('button', { type: 'button', class: 'btn btn-primary sc-share', disabled: true }, 'Partager ma story');
  const captionInput = h('input', { class: 'input sc-caption', type: 'text', maxlength: 200, placeholder: 'Ajoute une légende…', 'aria-label': 'Légende' });
  const textArea = h('textarea', { class: 'sc-text', maxlength: 400, rows: 4, placeholder: 'Écris quelque chose…', 'aria-label': 'Texte de la story' });
  const closeBtn = h('button', { type: 'button', class: 'sv-btn', 'aria-label': 'Fermer' }, icon('x'));
  const root = h('div', { class: 'sc', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Nouvelle story' },
    h('header', { class: 'sc-head' }, closeBtn, h('b', null, 'Nouvelle story'), h('span', { class: 'sv-btn', 'aria-hidden': 'true' })),
    stage, tools, h('footer', { class: 'sc-foot' }, shareBtn), fileInput);
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const revoke = () => {
    if (S.url) URL.revokeObjectURL(S.url);
    S.url = null;
  };
  let leave = null;
  function close() {
    if (S.busy) return;
    leave?.();
    leave = null;
    revoke();
    document.removeEventListener('keydown', onKey);
    root.remove();
    document.body.style.overflow = prevOverflow;
  }
  const onKey = (e) => e.key === 'Escape' && !document.querySelector('.modal-backdrop') && close();
  document.addEventListener('keydown', onKey);
  closeBtn.addEventListener('click', close);

  function choose() {
    S.mode = null;
    revoke();
    shareBtn.disabled = true;
    tools.replaceChildren();
    stage.replaceChildren(h('div', { class: 'sc-choice' },
      h('button', { type: 'button', class: 'sc-pick', onclick: () => fileInput.click() }, h('span', { class: 'sc-pick-ic' }, icon('photo')), h('b', null, 'Photo ou vidéo'), h('small', null, 'Depuis ta galerie ou ton appareil photo')),
      h('button', { type: 'button', class: 'sc-pick', onclick: textMode }, h('span', { class: 'sc-pick-ic' }, icon('type')), h('b', null, 'Texte'), h('small', null, 'Un mot sur un fond de couleur'))));
  }

  const swatches = () => h('div', { class: 'sc-swatches', role: 'radiogroup', 'aria-label': 'Couleur du fond' }, BACKGROUNDS.map((b) => {
    const sw = h('button', { type: 'button', role: 'radio', class: `sc-swatch${S.bg === b ? ' on' : ''}`, 'aria-checked': String(S.bg === b), 'aria-label': `Fond ${b.key}`, style: { background: b.grad ? `linear-gradient(135deg, ${b.grad.join(', ')})` : b.fill } });
    sw.addEventListener('click', () => {
      S.bg = b;
      paintText();
      tools.querySelectorAll('.sc-swatch').forEach((x) => {
        x.classList.toggle('on', x === sw);
        x.setAttribute('aria-checked', String(x === sw));
      });
    });
    return sw;
  }));
  const card = h('div', { class: 'sc-card' }, textArea);
  function paintText() {
    card.style.background = S.bg.grad ? `linear-gradient(135deg, ${S.bg.grad.join(', ')})` : S.bg.fill;
    card.style.color = S.bg.ink || '#fff';
    const n = textArea.value.length;
    textArea.style.fontSize = `${n < 30 ? 34 : n < 80 ? 28 : n < 160 ? 23 : 19}px`;
  }
  function textMode() {
    S.mode = 'text';
    revoke();
    stage.replaceChildren(card);
    tools.replaceChildren(swatches(), h('button', { type: 'button', class: 'link-btn sc-back', onclick: choose }, 'Choisir une photo à la place'));
    paintText();
    shareBtn.disabled = !textArea.value.trim();
    setTimeout(() => textArea.focus(), 50);
  }
  textArea.addEventListener('input', () => {
    paintText();
    shareBtn.disabled = !textArea.value.trim();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    const isVideo = isVideoFile(file);
    if (!isVideo && !String(file.type).startsWith('image/') && !/\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name || '')) return toast('Choisis une photo ou une vidéo.', 'error');
    revoke();
    S.file = file;
    S.info = null;
    S.mode = isVideo ? 'video' : 'photo';
    S.url = URL.createObjectURL(file);
    shareBtn.disabled = true;
    if (isVideo) {
      stage.replaceChildren(spinner());
      try {
        S.info = await readVideoInfo(file);
      } catch (err) {
        toast(err.message || 'Cette vidéo ne peut pas être lue.', 'error');
        return choose();
      }
      if (S.info.duration > MAX_VIDEO_S + 0.5) {
        toast(`Une story dure ${MAX_VIDEO_S} secondes au plus. Coupe ta vidéo avant de l’ajouter.`, 'error');
        return choose();
      }
      const v = noSave(h('video', { class: 'sc-media', src: S.url, playsinline: true, muted: true, loop: true, autoplay: true }));
      v.muted = true;
      v.playsInline = true;
      stage.replaceChildren(v);
      v.play().catch(() => {});
    } else {
      stage.replaceChildren(h('img', { class: 'sc-media', src: S.url, alt: 'Aperçu de la story' }));
    }
    tools.replaceChildren(captionInput, h('button', { type: 'button', class: 'link-btn sc-back', onclick: choose }, 'Changer'));
    shareBtn.disabled = false;
  });

  shareBtn.addEventListener('click', async () => {
    if (S.busy || !S.mode) return;
    S.busy = true;
    shareBtn.disabled = true;
    root.classList.add('busy');
    const label = (t) => (shareBtn.textContent = t);
    const release = holdUpload();
    try {
      const caption = S.mode === 'text' ? '' : captionInput.value.trim();
      if (S.mode === 'video') {
        const video = await uploadVideo(S.file, S.info, (step, f) => label(step === 'prepare' ? 'Préparation…' : `Envoi ${Math.min(99, Math.round((f || 0) * 100))} %`));
        label('Publication…');
        await api.post('/api/stories', { video: video.id, caption });
      } else {
        label('Envoi…');
        const file = S.mode === 'text' ? await renderTextStory(textArea.value.trim(), S.bg) : await shrinkImage(S.file, 1920, 0.9);
        const fd = new FormData();
        fd.append('image', file, 'story.jpg');
        if (caption) fd.append('caption', caption);
        await api.post('/api/stories', fd);
      }
      S.busy = false;
      toast('Ta story est en ligne pour 24 h');
      changed();
      close();
    } catch (err) {
      S.busy = false;
      root.classList.remove('busy');
      shareBtn.disabled = false;
      label('Partager ma story');
      toast(err.status === 0 ? 'Connexion perdue : réessaie.' : err.message || 'Envoi impossible', 'error');
    } finally {
      release();
    }
  });

  document.body.append(root);
  leave = openLayer(close);
  activeComposer = { close };
  choose();
  return { close };
}

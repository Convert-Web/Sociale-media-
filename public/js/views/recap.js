// Récap de l'année (« Ton année sur AURUM ») : un diaporama plein écran qui se regarde comme une
// story (toucher à droite : suivant, à gauche : précédent, maintenir : pause), puis l'image à partager,
// dessinée par le serveur au format story. Les écrans sans chiffre sont sautés.
import { api, enc } from '../api.js';
import { navigate } from '../router.js';
import { h, icon, avatar, toast, spinner, emptyState, verifiedMark } from '../dom.js';
import { parisMonth } from '../components/recap-entry.js';

const SLIDE_MS = 6500;
const fr = (n) => Number(n || 0).toLocaleString('fr-FR');
const plural = (n, one, many) => (Number(n) >= 2 ? many : one);
const firstName = (u) => String(u?.displayName || u?.username || '').trim().split(/\s+/)[0];
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// Gros chiffre qui défile jusqu'à sa valeur à l'arrivée de l'écran
const big = (n, unit) => h('p', { class: 'rc-big' }, h('b', { class: 'rc-num', dataset: { to: String(n) } }, fr(n)), unit ? h('span', null, unit) : null);
const kicker = (text) => h('p', { class: 'rc-kicker' }, text);
const person = (u, size = 'xl') => h('span', { class: 'rc-person' }, avatar(u, size), h('span', null, h('b', null, u.displayName, u.verified ? verifiedMark() : null), h('small', null, `@${u.username}`)));

function leave() {
  if (history.length > 1) history.back();
  else navigate('/');
}

// Les écrans du récap, dans l'ordre ; null quand il n'y a rien à montrer
function buildSlides(r, { onShare, onSave, onReplay, image }) {
  const v = r.viewer;
  const c = r.creator;
  const s = r.social;
  const go = (to) => (e) => {
    e.preventDefault();
    navigate(to);
  };
  const slides = [
    {
      key: 'intro',
      tone: 'grad',
      body: () => [
        kicker(r.finished ? `Récap ${r.year}` : `Récap ${r.year} · en cours`),
        h('h1', { class: 'rc-title' }, 'Ton année sur AURUM'),
        h('p', { class: 'rc-text' }, `Ce que tu as regardé, publié et partagé en ${r.year}.`),
        h('p', { class: 'rc-hint' }, 'Touche l’écran pour continuer'),
      ],
    },
    v.videos > 0 && {
      key: 'watch',
      tone: 'night',
      body: () => [
        kicker('Tu as regardé'),
        big(v.videos, plural(v.videos, 'vidéo', 'vidéos')),
        h('p', { class: 'rc-text' }, v.minutes > 0
          ? `${fr(v.minutes)} ${plural(v.minutes, 'minute', 'minutes')} en tout, sur ${fr(v.days)} ${plural(v.days, 'jour', 'jours')}.`
          : `Sur ${fr(v.days)} ${plural(v.days, 'jour', 'jours')}.`),
      ],
    },
    v.creators.length > 0 && {
      key: 'creators',
      tone: 'violet',
      body: () => {
        const [top, ...others] = v.creators;
        return [
          kicker('Ton compte préféré'),
          h('a', { class: 'rc-act rc-fav', href: `/@${enc(top.username)}`, onclick: go(`/@${enc(top.username)}`) }, person(top, 'xxl')),
          h('p', { class: 'rc-text' }, `${fr(top.videos)} ${plural(top.videos, 'vidéo regardée', 'vidéos regardées')}${top.minutes > 0 ? `, ${fr(top.minutes)} ${plural(top.minutes, 'minute', 'minutes')}` : ''}.`),
          others.length ? h('div', { class: 'rc-others' }, h('small', null, 'Juste derrière'), ...others.map((u) => h('a', { class: 'rc-act rc-chip', href: `/@${enc(u.username)}`, onclick: go(`/@${enc(u.username)}`) }, avatar(u, 'xs'), `@${u.username}`))) : null,
        ];
      },
    },
    v.tags.length > 0 && {
      key: 'tags',
      tone: 'mint',
      body: () => [
        kicker('Ce qui t’a le plus plu'),
        h('ol', { class: 'rc-tags' }, ...v.tags.map((t, i) => h('li', null, h('span', null, String(i + 1)), h('a', { class: 'rc-act', href: `/tag/${enc(t)}`, onclick: go(`/tag/${enc(t)}`) }, `#${t}`)))),
      ],
    },
    v.likes + v.comments > 0 && {
      key: 'love',
      tone: 'rose',
      body: () => [
        kicker('Tu as donné'),
        big(v.likes, 'j’aime'),
        v.comments ? h('p', { class: 'rc-text' }, `et écrit ${fr(v.comments)} ${plural(v.comments, 'commentaire', 'commentaires')}.`) : null,
      ],
    },
    c.posts > 0
      ? {
          key: 'creator',
          tone: 'night',
          body: () => [
            kicker('Tu as publié'),
            big(c.posts, plural(c.posts, 'fois', 'fois')),
            h('div', { class: 'rc-stats' },
              h('span', null, h('b', null, fr(c.views)), plural(c.views, 'vue', 'vues')),
              h('span', null, h('b', null, fr(c.likes)), plural(c.likes, 'j’aime reçu', 'j’aime reçus')),
              h('span', null, h('b', null, fr(c.comments)), plural(c.comments, 'commentaire', 'commentaires'))),
            c.top
              ? h('a', { class: 'rc-act rc-best', href: c.top.url, onclick: go(c.top.url) },
                  c.top.image ? h('img', { src: c.top.image, alt: '', loading: 'lazy', draggable: 'false' }) : h('span', { class: 'rc-best-blank' }, icon('play')),
                  h('span', null, h('small', null, 'Celle qui a le plus fait réagir'), h('b', null, c.top.body || 'Ta publication'), h('em', null, `${fr(c.top.likes)} ${plural(c.top.likes, 'j’aime', 'j’aime')}`)))
              : null,
          ],
        }
      : {
          key: 'creator',
          tone: 'night',
          body: () => [
            kicker('Et toi ?'),
            h('h2', { class: 'rc-title' }, r.finished || parisMonth() === 12 ? `Et si ${r.year + 1} était ton année ?` : 'Ta première vidéo t’attend.'),
            h('p', { class: 'rc-text' }, 'Une idée, ton téléphone, et c’est parti.'),
            h('a', { class: 'rc-act btn btn-primary', href: '/creer', onclick: go('/creer') }, icon('plus', 'icon-sm'), 'Créer une vidéo'),
          ],
        },
    c.followers > 0 && {
      key: 'followers',
      tone: 'sky',
      body: () => [
        kicker('Ta communauté a grandi'),
        big(c.followers, plural(c.followers, 'nouvel abonné', 'nouveaux abonnés')),
      ],
    },
    (s.messages > 0 || s.friend || s.flame || s.lives.count > 0) && {
      key: 'social',
      tone: 'gold',
      body: () => [
        kicker('Côté messages'),
        big(s.messages, plural(s.messages, 'message envoyé', 'messages envoyés')),
        s.friend
          ? h('div', { class: 'rc-card' }, h('small', null, 'Ton complice de l’année'), person(s.friend.user, 'lg'), h('em', null, `${fr(s.friend.messages)} ${plural(s.friend.messages, 'message échangé', 'messages échangés')}`))
          : null,
        s.flame
          ? h('p', { class: 'rc-text' }, `Plus belle flamme : ${fr(s.flame.points)} ${s.flame.level?.emoji || '🔥'} avec ${firstName(s.flame.user)}${s.flame.level ? ` (${s.flame.level.name})` : ''}.`)
          : null,
        s.lives.count > 0
          ? h('p', { class: 'rc-text' }, `${fr(s.lives.count)} LIVE lancé${s.lives.count > 1 ? 's' : ''}${s.lives.peak > 1 ? `, jusqu’à ${fr(s.lives.peak)} spectateurs en même temps` : ''}.`)
          : null,
      ],
    },
    {
      key: 'persona',
      tone: 'grad',
      body: () => [
        kicker(`Ton style en ${r.year}`),
        h('h2', { class: 'rc-title rc-persona' }, r.persona.title),
        h('p', { class: 'rc-text' }, r.persona.line),
      ],
    },
    {
      key: 'summary',
      tone: 'ink',
      last: true,
      body: () => [
        h('div', { class: 'rc-shot' }, image),
        h('div', { class: 'rc-actions' },
          h('button', { type: 'button', class: 'rc-act btn btn-primary', onclick: onShare }, icon('share', 'icon-sm'), 'Partager'),
          h('button', { type: 'button', class: 'rc-act btn btn-secondary', onclick: onSave }, icon('download', 'icon-sm'), 'Enregistrer l’image'),
          h('button', { type: 'button', class: 'rc-act btn btn-ghost', onclick: onReplay }, icon('refresh', 'icon-sm'), 'Revoir')),
      ],
    },
  ];
  return slides.filter(Boolean);
}

// Chiffres qui montent jusqu'à leur valeur (moins d'une seconde)
function countUp(root) {
  const nums = [...root.querySelectorAll('.rc-num')];
  if (reduceMotion()) return;
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 900);
    const e = 1 - (1 - k) ** 3;
    for (const el of nums) el.textContent = fr(Math.round(Number(el.dataset.to) * e));
    if (k < 1 && root.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

export async function recapView(ctx) {
  const asked = ctx.query.get('annee');
  ctx.title = 'Ton récap — AURUM';
  let recap;
  try {
    ({ recap } = await api.get(`/api/recap${asked ? `?year=${enc(asked)}` : ''}`));
  } catch (err) {
    return h('div', { class: 'rc rc-error' }, emptyState('alert', 'Récap indisponible', err.message, h('button', { type: 'button', class: 'btn btn-primary', onclick: leave }, 'Retour')));
  }
  ctx.title = `Ton récap ${recap.year} — AURUM`;

  // L'image du récap : demandée une fois, gardée pour l'aperçu, le partage et l'enregistrement
  const imageUrl = `/api/recap/image?year=${recap.year}`;
  const fileName = `aurum-recap-${recap.year}.jpg`;
  let blob = null;
  let objectUrl = '';
  const shot = h('img', { class: 'rc-img', alt: `Mon année ${recap.year} sur AURUM : ${recap.persona.title}`, draggable: 'false' });
  const shotWrap = h('div', { class: 'rc-img-wrap loading' }, spinner(), shot);
  let fetching = null;
  const getBlob = () => {
    fetching ??= fetch(imageUrl, { credentials: 'same-origin' }).then((res) => {
      if (!res.ok) throw new Error('Image indisponible pour le moment.');
      return res.blob();
    }).then((b) => {
      blob = b;
      objectUrl = URL.createObjectURL(b);
      shot.src = objectUrl;
      return b;
    }).catch((err) => {
      fetching = null;
      throw err;
    });
    return fetching;
  };
  shot.addEventListener('load', () => shotWrap.classList.remove('loading'));

  function saveImage() {
    const go = (b) => {
      const a = h('a', { href: objectUrl || URL.createObjectURL(b), download: fileName });
      document.body.append(a);
      a.click();
      a.remove();
      toast('Image enregistrée');
    };
    if (blob) return go(blob);
    getBlob().then(go, (err) => toast(err.message, 'error'));
  }
  async function shareImage() {
    // Partage du fichier (téléphone) ; sinon, l'image est enregistrée
    const file = blob ? new File([blob], fileName, { type: 'image/jpeg' }) : null;
    if (file && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: `Mon année ${recap.year} sur AURUM` });
      } catch (err) {
        if (err?.name !== 'AbortError') saveImage();
      }
      return;
    }
    if (!blob) {
      try {
        await getBlob();
      } catch (err) {
        return toast(err.message, 'error');
      }
    }
    saveImage();
  }

  let index = 0;
  let elapsed = 0;
  let last = performance.now();
  let raf = 0;
  let held = false;
  let done = false;
  const bars = h('div', { class: 'rc-bars', 'aria-hidden': 'true' });
  const slideBox = h('div', { class: 'rc-slides', 'aria-live': 'polite' });
  const closeBtn = h('button', { type: 'button', class: 'rc-close', 'aria-label': 'Fermer le récap', onclick: leave }, icon('x'));
  const prevZone = h('button', { type: 'button', class: 'rc-zone prev', 'aria-label': 'Écran précédent' });
  const nextZone = h('button', { type: 'button', class: 'rc-zone next', 'aria-label': 'Écran suivant' });
  const stage = h('div', { class: 'rc-stage' }, slideBox, prevZone, nextZone, h('div', { class: 'rc-top' }, bars, closeBtn));
  const root = h('section', { class: 'rc', 'aria-label': `Ton récap ${recap.year}` }, stage);

  const slides = buildSlides(recap, {
    image: shotWrap,
    onShare: shareImage,
    onSave: saveImage,
    onReplay: () => show(0),
  });
  bars.append(...slides.map(() => h('i', null, h('b'))));
  const setBars = (ratio) => {
    [...bars.children].forEach((bar, i) => {
      bar.firstChild.style.transform = `scaleX(${i < index ? 1 : i === index ? Math.max(0, Math.min(1, ratio)) : 0})`;
    });
  };

  function show(i) {
    index = Math.max(0, Math.min(slides.length - 1, i));
    elapsed = 0;
    last = performance.now();
    const sl = slides[index];
    const el = h('div', { class: `rc-slide tone-${sl.tone} key-${sl.key}` }, h('div', { class: 'rc-body' }, ...sl.body().filter(Boolean)));
    slideBox.replaceChildren(el);
    root.dataset.slide = sl.key;
    root.dataset.tone = sl.tone;
    requestAnimationFrame(() => el.classList.add('in'));
    countUp(el);
    setBars(sl.last ? 1 : 0);
    if (sl.last) getBlob().catch((err) => shotWrap.replaceChildren(h('p', { class: 'rc-text' }, err.message)));
    // L'image est préparée pendant l'avant-dernier écran
    if (index === slides.length - 2) getBlob().catch(() => {});
  }
  const next = () => (index < slides.length - 1 ? show(index + 1) : null);
  const prev = () => show(index - 1);

  function tick(now) {
    if (done) return;
    const dt = now - last;
    last = now;
    const sl = slides[index];
    if (!sl.last && !held && !document.hidden) {
      elapsed += dt;
      setBars(elapsed / SLIDE_MS);
      if (elapsed >= SLIDE_MS) next();
    }
    raf = requestAnimationFrame(tick);
  }

  // Toucher : gauche = précédent, droite = suivant ; maintenir = pause ; glisser vers le bas = fermer
  let start = null;
  let holdTimer = 0;
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.rc-act, .rc-close')) return;
    start = { x: e.clientX, y: e.clientY };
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
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) return leave();
    if (wasHeld || Math.abs(dx) > 30) return;
    stage.dataset.tap = '1';
  };
  stage.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dy = e.clientY - start.y;
    if (Math.abs(e.clientX - start.x) > 10 || Math.abs(dy) > 10) clearTimeout(holdTimer);
    if (dy > 0 && dy > Math.abs(e.clientX - start.x)) stage.style.transform = `translateY(${dy}px) scale(${Math.max(0.88, 1 - dy / 1400)})`;
  });
  stage.addEventListener('pointerup', (e) => endPointer(e));
  stage.addEventListener('pointercancel', (e) => endPointer(e, true));
  const zoneClick = (fn) => (e) => {
    if (e.detail === 0 || stage.dataset.tap === '1') fn();
    delete stage.dataset.tap;
  };
  prevZone.addEventListener('click', zoneClick(prev));
  nextZone.addEventListener('click', zoneClick(next));

  const onKey = (e) => {
    if (document.querySelector('.sheet-backdrop, .modal-backdrop')) return;
    if (e.key === 'Escape') leave();
    else if (e.key === 'ArrowRight') next();
    else if (e.key === 'ArrowLeft') prev();
  };
  const onVisibility = () => {
    last = performance.now();
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVisibility);
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  ctx.onCleanup(() => {
    done = true;
    cancelAnimationFrame(raf);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisibility);
    document.body.style.overflow = prevOverflow;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });

  show(0);
  raf = requestAnimationFrame(tick);
  setTimeout(() => closeBtn.focus({ preventScroll: true }), 60);
  return root;
}

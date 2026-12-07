// Page d'entrée : un visiteur sans compte arrive ici avant tout le reste (vidéos, Actu, profils,
// liens partagés). Il crée un compte ou se connecte, puis il est emmené là où il voulait aller.
import { safePath } from '../router.js';
import { api, enc } from '../api.js';
import { h, icon, avatar, logoMark, syncThemeColor, verifiedMark } from '../dom.js';
import { installButton } from '../install.js';
import { rememberInvite, pendingInvite } from '../components/invite.js';
import { noSave, preloadVideo, relaxPreload, setSource, PRIO } from '../components/video.js';
import { goodNetwork } from '../prefetch.js';

// Ce que la personne voulait ouvrir (lien partagé, notification) : dit en clair sur la page
function intent(suite) {
  if (!suite || suite === '/') return null;
  const name = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  let m;
  if ((m = /^\/@([^/?#]+)\/video\/\d+/.exec(suite))) return `Connecte-toi pour voir la vidéo de @${name(m[1])}.`;
  if ((m = /^\/live\/([^/?#]+)/.exec(suite))) return `Connecte-toi pour rejoindre le LIVE de @${name(m[1])}.`;
  if (/^\/actu\/\d+/.test(suite)) return 'Connecte-toi pour lire cette actualité.';
  if ((m = /^\/@([^/?#]+)/.exec(suite))) return `Connecte-toi pour voir le profil de @${name(m[1])}.`;
  if (/^\/(messages|boite|activite)/.test(suite)) return 'Connecte-toi pour retrouver tes messages et ton activité.';
  if (/^\/creer/.test(suite)) return 'Connecte-toi pour publier ta vidéo.';
  return 'Connecte-toi pour continuer.';
}

// ---------------------------------------------------------------------------
// Le mur : les vraies vidéos publiques d'AURUM, en éventail, qui flottent doucement. Celle du
// milieu joue en boucle, sans le son, sur un bon réseau (Wi-Fi, 4G, 5G) ; sinon, son image.
// L'émoji de la publication est posé dessus comme un autocollant. Rien d'inventé : sans
// vidéo publique, pas de mur.
// ---------------------------------------------------------------------------
const SLOTS = ['c', 'l', 'r', 'fl', 'fr']; // milieu, gauche, droite, bord gauche, bord droit
// Un vrai émoji (drapeau, teinte de peau et famille compris) ; jamais ©, ® ou ™
const EMOJI = /\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*/u;
const LIGHT = 10 * 1024 * 1024; // vidéo du milieu : 10 Mo au plus (sinon son image seulement)
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let kept = null; // { posts, at } : retour sur la page sans rien attendre (5 minutes)

const isLight = (p) => Boolean(p.video?.url && p.video.size > 0 && p.video.size <= LIGHT);
export const firstEmoji = (text) => EMOJI.exec(text || '')?.[0] || null;

// Les publications du mur (5 au plus, chacune avec son image) ; au milieu, la première vidéo
// assez légère pour jouer
export function pickWall(posts) {
  const list = (posts || []).filter((p) => p.video?.poster || p.images?.[0]);
  const light = list.findIndex(isLight);
  if (light > 0) list.unshift(...list.splice(light, 1));
  return list.slice(0, SLOTS.length);
}
function wallPosts() {
  if (kept && Date.now() - kept.at < 5 * 60e3) return Promise.resolve(kept.posts);
  return api.get('/api/feed/foryou?limit=8').then(({ posts }) => {
    const list = pickWall(posts);
    if (list.length) kept = { posts: list, at: Date.now() };
    return list;
  });
}

function wall(ctx) {
  const stage = h('div', { class: 'land-stage' });
  const el = h('div', { class: 'land-wall', 'aria-hidden': 'true' }, stage);
  let player = null;
  let wanted = null;
  let gone = false;
  const awake = () => player && (document.hidden ? player.pause() : player.play().catch(() => {}));
  document.addEventListener('visibilitychange', awake);
  ctx.onCleanup(() => {
    gone = true;
    document.removeEventListener('visibilitychange', awake);
    // Page quittée (inscription, connexion) : la vidéo s'arrête, son téléchargement aussi (seul
    // son début reste voulu : elle démarrera aussitôt si le fil la montre)
    if (wanted) relaxPreload(wanted);
    if (player) {
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
  });
  // Vidéo du milieu : téléchargée par morceaux (gardés par le réseau de Vercel, comme dans le
  // fil), puis lue depuis le téléphone ; d'ici là, son image
  const play = (shot, v) => {
    wanted = v;
    preloadVideo(v, { prio: PRIO.later })?.then((url) => {
      if (!url || gone) return;
      const vid = noSave(document.createElement('video'));
      vid.muted = true;
      vid.defaultMuted = true;
      vid.playsInline = true;
      vid.loop = true;
      vid.setAttribute('muted', '');
      vid.setAttribute('playsinline', '');
      vid.addEventListener('playing', () => shot.classList.add('playing'), { once: true });
      setSource(vid, v, url);
      shot.append(vid);
      player = vid;
      if (!document.hidden) vid.play().catch(() => {}); // économie d'énergie (iPhone) : l'image reste
    });
  };
  wallPosts()
    .then((posts) => {
      if (gone) return;
      if (!posts.length) {
        el.hidden = true;
        return;
      }
      posts.forEach((p, i) => {
        const img = h('img', { src: p.video?.poster || p.images[0], alt: '', draggable: 'false', fetchpriority: i === 0 ? 'high' : 'low' });
        const shot = h('div', { class: 'land-shot' }, img);
        const card = h('div', { class: `land-card land-${SLOTS[i]}` }, shot);
        const emoji = i < 3 ? firstEmoji(p.body) : null;
        if (emoji) card.append(h('span', { class: 'land-emoji' }, emoji));
        const show = () => card.classList.add('in');
        img.addEventListener('load', show, { once: true });
        img.addEventListener('error', () => card.remove(), { once: true });
        setTimeout(show, 900); // image lente : la carte arrive quand même, l'image suit
        stage.append(card);
        if (i === 0 && isLight(p) && goodNetwork() && !still()) play(shot, p.video);
      });
    })
    .catch(() => {
      el.hidden = true;
    });
  return el;
}

export function landingView(ctx) {
  ctx.title = 'AURUM — Crée ton compte ou connecte-toi';
  ctx.description = 'Des vidéos courtes de tes amis, et l’actu du jour en vidéo. Crée ton compte AURUM gratuitement.';
  // Page toujours sombre (comme le fil) : barre d'état et bandeau du haut en noir
  document.documentElement.classList.add('feed-mode');
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = '#000000';
  ctx.onCleanup(() => {
    document.documentElement.classList.remove('feed-mode');
    syncThemeColor();
  });

  const suite = safePath(ctx.query.get('suite'), '');
  const q = suite ? `?suite=${encodeURIComponent(suite)}` : '';
  const why = intent(suite);
  // Invitation (« Rejoins-moi sur AURUM ») : la page est au nom de la personne qui invite
  if (ctx.query.get('par')) rememberInvite(ctx.query.get('par'));
  const by = pendingInvite();
  const invite = h('div', { class: 'land-invite', hidden: true });
  if (by) {
    api.get(`/api/users/${enc(by)}`).then(({ user }) => {
      if (!user || user.locked) return;
      invite.hidden = false;
      invite.replaceChildren(avatar(user, 'sm'), h('span', null, h('b', null, user.displayName, user.verified ? verifiedMark() : null), h('small', null, 't’invite sur AURUM')));
    }).catch(() => {});
  }
  return h('div', { class: 'land' },
    h('header', { class: 'land-top' }, logoMark(30), h('span', { class: 'land-name' }, 'AURUM'),
      installButton((open) => h('button', { type: 'button', class: 'land-install', onclick: open }, icon('download', 'icon-sm'), 'Installer l’appli'))),
    h('div', { class: 'land-body' },
      wall(ctx),
      h('div', { class: 'land-copy' },
        h('main', { class: 'land-main' },
          invite,
          h('h1', null, h('span', null, 'Filme ta journée.'), h('span', null, 'Regarde celle des autres.')),
          h('p', { class: 'land-sub' }, why || 'Des vidéos courtes de tes amis, et l’actu du jour en vidéo.')),
        h('footer', { class: 'land-cta' },
          h('a', { href: `/inscription${q}`, class: 'btn btn-lg btn-block land-primary' }, 'Créer un compte'),
          h('p', { class: 'land-login' }, 'Déjà inscrit ? ', h('a', { href: `/connexion${q}` }, 'Se connecter')),
          h('p', { class: 'land-legal' },
            'En continuant, tu acceptes les ', h('a', { href: '/cgu' }, 'conditions d’utilisation'),
            ' et la ', h('a', { href: '/confidentialite' }, 'politique de confidentialité'), '.')))));
}

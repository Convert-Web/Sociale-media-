// Tout prêt d'avance : dès l'ouverture, les écrans principaux (Boîte, Messages, Activité, profil,
// Explorer, Actu, Abonnements, Amis, LIVE, stories…) sont téléchargés en coulisse, avec leurs
// photos et le début de leurs vidéos ; ils sont ensuite relus régulièrement tant qu'on se sert
// de l'application. Un écran ouvert affiche donc aussitôt son contenu, sans roue qui tourne.
// - les textes d'abord (quelques Ko, ce sont eux qui ouvrent les écrans), deux à la fois au plus ;
//   les photos et vidéos ensuite, en priorité basse ;
// - rien quand l'application est en arrière-plan ou que l'on ne s'en sert plus depuis 3 minutes ;
// - une action (abonnement, message, publication…) fait oublier ce qu'elle rend périmé ;
// - conversations et groupes lus d'avance sans être marqués comme lus (le « Vu » reste exact) ;
// - réseau lent (3G, 2G) ou mode « économie de données » : seulement les textes.
import { configureKeep, preload, keptAge, keptData, forget, keyOf, enc } from './api.js';
import { store } from './store.js';
import { warmImages } from './warm.js';
import { warmStart } from './components/video.js';

const MIN = 60 * 1000;

// Adresses gardées quand un écran les demande (premières pages), et pour combien de temps
const KEEP = [
  [/^\/api\/conversations$/, 2 * MIN],
  [/^\/api\/notifications(\?type=followers)?$/, 2 * MIN],
  [/^\/api\/me\/(requests|invites)$/, 3 * MIN],
  [/^\/api\/stories$/, 2 * MIN],
  [/^\/api\/live$/, MIN],
  [/^\/api\/feed\/(following|friends)$/, 3 * MIN],
  [/^\/api\/discover$/, 4 * MIN],
  [/^\/api\/actu\/une$/, 4 * MIN],
  [/^\/api\/actu\?kind=article$/, 4 * MIN],
  [/^\/api\/users\/[^/?]+(\/posts)?$/, 3 * MIN],
  [/^\/api\/posts\/\d+$/, 2 * MIN],
  [/^\/api\/(tags|sounds)\/[^/?]+(\/posts)?$/, 3 * MIN],
  [/^\/api\/subjects\/today$/, 2 * MIN],
  [/^\/api\/trending$/, 5 * MIN],
];
const ttlOf = (key) => KEEP.find(([re]) => re.test(key))?.[1] || 0;

// ---------------------------------------------------------------------------
// Ce qu'une écriture rend périmé
// ---------------------------------------------------------------------------
// Sans effet sur ce qui est gardé : vues, durée regardée, partage compté, cœur sur un commentaire,
// envoi de vidéo ou de photo (morceaux), « écrit… », traductions, erreurs, mesure d'audience,
// LIVE en cours
const QUIET = /^\/api\/(posts\/\d+\/(view|watch|share)$|comments\/\d+\/like$|client-errors$|translate$|push\/|conversations\/[^/]+\/typing$|groups\/\d+\/typing$|a$|videos(\/|$)|media$|me\/lang$|live\/\d+\/(join|leave|like|comment|event|offer|answer)$)/;
// Une seule publication (cœur, favori, republication, commentaire, épingle, « pas intéressé »)
const ON_POST = /^\/api\/posts\/(\d+)\/(like|favorite|repost|comments|not-interested|pin)$/;
// Messages et groupes : envoi, lecture, réaction, retrait, partage ; groupe créé, modifié, quitté,
// membres, admins, sourdine
const ON_DM = /^\/api\/(conversations\/[^/]+(\/read)?|messages\/\d+(\/react)?|share\/dm|groups(\/\d+(\/(read|mute|leave|members(\/\d+)?|admins\/\d+|messages\/\d+(\/react)?))?)?)$/;
const ON_NOTIF = /^\/api\/notifications\/read$/;
const ON_STORY = /^\/api\/stories\/\d+\/(view|like)$/;

const isDm = (key) => key.startsWith('/api/conversations') || key.startsWith('/api/groups/');
const isNotif = (key) => key.startsWith('/api/notifications');

function onWrite(_method, url) {
  const path = url.split('?')[0];
  if (QUIET.test(path)) return;
  let m;
  if ((m = ON_POST.exec(path))) {
    // Les pages qui montrent cette publication (compteurs, cœur) : relues au prochain tour
    const re = new RegExp(`"id":${m[1]}[,}]`);
    forget((_key, text) => re.test(text));
    return;
  }
  if (ON_DM.test(path)) {
    forget(isDm);
    soon();
    return;
  }
  if (ON_NOTIF.test(path)) {
    forget(isNotif);
    return;
  }
  if (ON_STORY.test(path)) {
    forget((key) => key === '/api/stories');
    return;
  }
  // Le reste (abonnement, blocage, publication, profil, réglages, story, LIVE…) : tout est oublié,
  // puis relu peu après
  forget();
  soon();
}

configureKeep({ ttl: ttlOf, onWrite });

// ---------------------------------------------------------------------------
// Photos et vidéos de ce qui vient d'être lu : sur un bon réseau seulement (Wi-Fi, 4G, 5G ; réseau
// inconnu comme sur iPhone), et une fois les textes du tour arrivés
// ---------------------------------------------------------------------------
export function goodNetwork() {
  const c = navigator.connection;
  if (!c) return true;
  return !c.saveData && !/(^|-)2g$|^3g$/.test(c.effectiveType || '') && !(c.downlink > 0 && c.downlink < 2);
}
const later = [];
function media(fn) {
  if (!goodNetwork()) return;
  later.push(fn);
  flushMedia();
}
function flushMedia() {
  if (workers > 0 || queue.length) return;
  for (const fn of later.splice(0)) {
    try {
      fn();
    } catch {
      /* sans importance */
    }
  }
}

// Toutes les images d'une réponse (photos de profil, aperçus des vidéos, photos, images de l'Actu,
// photos et aperçus des messages), dans l'ordre d'affichage
const IMAGE_KEYS = new Set(['avatar', 'poster', 'image', 'images', 'media', 'cover']);
const IMAGE_URL = /^(\/media\/|https:\/\/)/;
const NOT_IMAGE = /\.(mp4|webm|mov|mp3|m4a|aac|ogg)(\?|$)/i;
function imagesIn(data, max = 40) {
  const out = [];
  const walk = (v, key) => {
    if (out.length >= max || v === null || v === undefined) return;
    if (typeof v === 'string') {
      if (IMAGE_KEYS.has(key) && IMAGE_URL.test(v) && !NOT_IMAGE.test(v)) out.push(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
      return;
    }
    if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, IMAGE_KEYS.has(key) && k === 'url' ? key : k);
  };
  walk(data, '');
  return out;
}
const images = (data) => media(() => warmImages(imagesIn(data)));

// Fils Abonnements et Amis : les images, et le début des deux premières vidéos
function feedMedia(d) {
  images(d);
  media(() => {
    for (const p of (d?.posts || []).slice(0, 2)) warmStart(p.video);
  });
}

// Stories : le début de la première story à voir de chaque compte (les 4 premiers)
function storiesMedia(d) {
  images(d);
  media(() => {
    for (const g of (d?.groups || []).slice(0, 4)) {
      const s = g.stories?.find((x) => !x.viewed) || g.stories?.[0];
      if (s?.video) warmStart(s.video);
    }
  });
}

// Liste des conversations : les 6 plus récentes (groupes compris) sont lues d'avance (sans être
// marquées comme lues), en premier
function convMedia(d) {
  images(d);
  const recent = [
    ...(d?.groups || []).map((g) => ({ at: g.lastMessage?.createdAt || 0, item: () => groupItem(g.id) })),
    ...(d?.conversations || []).map((c) => ({ at: c.lastMessage?.createdAt || 0, item: () => threadItem(c.user.username) })),
  ].sort((a, b) => b.at - a.at);
  enqueue(recent.slice(0, 6).map((x) => x.item()), true);
}

// Conversation : photos, aperçus des vidéos, publications et stories partagées ; la dernière
// publication partagée est préparée (sa page et le début de sa vidéo)
function threadMedia(d) {
  const msgs = d?.messages || [];
  images(msgs.slice(-20));
  const shared = [...msgs].reverse().find((m) => m.post && !m.post.unavailable && !m.deleted);
  if (shared) enqueue([item(`/api/posts/${shared.post.id}`, 2 * MIN, (p) => media(() => warmStart(p?.post?.video)))]);
}

// ---------------------------------------------------------------------------
// Ce qui est lu d'avance, et à quel rythme
// ---------------------------------------------------------------------------
function item(url, every, after = images, key = keyOf(url)) {
  return { url, key, every, ttl: ttlOf(key) || every + MIN, after };
}
// Conversation lue d'avance : rangée sous l'adresse normale, lue par messages.js (keptData)
function threadItem(username) {
  const u = enc(username);
  return { url: `/api/conversations/${u}?peek=1`, key: `/api/conversations/${u}`, every: MIN, ttl: 2 * MIN, after: threadMedia };
}
// Groupe lu d'avance : rangé sous l'adresse normale, lu par groups.js (keptGroup)
function groupItem(id) {
  return { url: `/api/groups/${id}?peek=1`, key: `/api/groups/${id}`, every: MIN, ttl: 2 * MIN, after: threadMedia };
}

function plan() {
  const u = store.user;
  if (!u) return [];
  const mine = `/api/users/${enc(u.username)}`;
  return [
    item('/api/conversations', MIN, convMedia),
    item('/api/notifications', MIN),
    item(mine, 3 * MIN),
    item(`${mine}/posts`, 3 * MIN),
    item('/api/stories', 90 * 1000, storiesMedia),
    item('/api/feed/following', 2 * MIN, feedMedia),
    item('/api/feed/friends', 2 * MIN, feedMedia),
    item('/api/discover', 3 * MIN),
    item('/api/actu/une', 3 * MIN),
    item('/api/actu?kind=article', 3 * MIN),
    item('/api/live', 50 * 1000),
    item('/api/subjects/today', 2 * MIN),
    item('/api/notifications?type=followers', 3 * MIN),
    store.counters.requests ? item('/api/me/requests', MIN) : null,
    item('/api/me/invites', 5 * MIN, null),
    item('/api/trending', 5 * MIN, null),
  ].filter(Boolean);
}

// File : deux lectures à la fois au plus, les plus utiles d'abord
const queue = [];
const busy = new Set();
let workers = 0;
function enqueue(items, first = false) {
  const add = items.filter((it) => !busy.has(it.key) && !queue.some((q) => q.key === it.key) && keptAge(it.key) >= it.every);
  if (first) queue.unshift(...add);
  else queue.push(...add);
  while (workers < 2 && queue.length) work();
}
async function work() {
  workers++;
  try {
    while (queue.length && store.user) {
      const it = queue.shift();
      busy.add(it.key);
      try {
        const data = await preload(it.url, { key: it.key, ttl: it.ttl, again: it.every });
        it.after?.(data);
      } catch {
        /* prochain tour */
      } finally {
        busy.delete(it.key);
      }
    }
  } finally {
    workers--;
    flushMedia();
  }
}

// Tours réguliers : seulement à l'écran, et tant que l'on se sert de l'application
let lastActive = Date.now();
function active() {
  const idle = Date.now() - lastActive > 3 * MIN;
  lastActive = Date.now();
  if (idle && started) soon(400); // retour après une pause : remise à jour aussitôt
}
for (const ev of ['pointerdown', 'keydown', 'scroll', 'touchstart']) addEventListener(ev, active, { passive: true, capture: true });
const awake = () => store.user && !document.hidden && Date.now() - lastActive < 3 * MIN;

function round() {
  if (awake()) enqueue(plan());
}
let soonTimer = 0;
function soon(ms = 2500) {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(round, ms);
}

// ---------------------------------------------------------------------------
// Ce que l'on s'apprête à ouvrir : dès que le doigt touche un lien (profil, vidéo, hashtag, son),
// sa page part au serveur ; l'écran qui s'ouvre l'attend au lieu de la redemander
// ---------------------------------------------------------------------------
function intent(path) {
  let m;
  const now = (url) => preload(url, { again: 30 * 1000 }).catch(() => null);
  if ((m = /^\/@([^/]+)\/video\/(\d+)$/.exec(path))) return now(`/api/posts/${m[2]}`).then((d) => warmStart(d?.post?.video));
  if ((m = /^\/@([^/]+)$/.exec(path))) {
    const u = enc(decodeURIComponent(m[1]));
    now(`/api/users/${u}`).then((d) => d?.user && images(d));
    now(`/api/users/${u}/posts`).then((d) => d && images(d));
    return null;
  }
  if ((m = /^\/tag\/([^/]+)$/.exec(path))) return now(`/api/tags/${enc(decodeURIComponent(m[1]))}`);
  if ((m = /^\/son\/(\d+)$/.exec(path))) return now(`/api/sounds/${m[1]}`);
  return null;
}
function onPointer(e) {
  if (!store.user || e.button > 0) return;
  const a = e.target?.closest?.('a[href]');
  if (!a) return;
  try {
    const url = new URL(a.href, location.origin);
    if (url.origin === location.origin && !url.search) intent(url.pathname);
  } catch {
    /* adresse invalide */
  }
}

// ---------------------------------------------------------------------------
// Écrans chargés à la demande (caméra, LIVE, portefeuille, studio, récap, administration) : leur
// code est téléchargé en coulisse, une fois, pour que leur première ouverture soit immédiate
// ---------------------------------------------------------------------------
let screensLoaded = false;
function loadScreens() {
  if (screensLoaded || !store.user) return;
  screensLoaded = true;
  const list = [() => import('./views/create.js'), () => import('./views/live.js'), () => import('./views/wallet.js'), () => import('./views/studio.js'), () => import('./views/recap.js')];
  if (store.user.isAdmin) list.push(() => import('./views/admin.js'));
  let i = 0;
  const next = () => i < list.length && list[i++]().catch(() => {}).finally(() => setTimeout(next, 300));
  next();
}

// ---------------------------------------------------------------------------
// Mise en route (après le premier affichage, quand la session est confirmée)
// ---------------------------------------------------------------------------
let owner = null;
let tick = 0;
let started = false;

function begin() {
  clearInterval(tick);
  tick = setInterval(round, 30 * 1000);
  // Premier tour une fois l'écran affiché et ses premières vidéos lancées ; le code des autres
  // écrans vient après les textes de ce tour
  setTimeout(() => {
    round();
    media(loadScreens);
  }, 1800);
}

export function startPrefetch(confirmed) {
  if (started) return;
  started = true;
  // Compte confirmé par le serveur, puis à chaque changement (connexion, déconnexion) : rien de
  // ce qui a été lu pour un autre compte ne reste
  const sync = () => {
    const id = store.user?.id || null;
    if (id === owner) return;
    owner = id;
    forget();
    queue.length = 0;
    clearInterval(tick);
    if (id) begin();
  };
  Promise.resolve(confirmed).catch(() => null).then(sync);
  store.on('user', sync);
  // Ce qui arrive en temps réel (ou par la relecture régulière) rend des pages périmées
  store.on('rt:message', () => {
    forget(isDm);
    soon(1500);
  });
  store.on('rt:msgupdate', () => forget(isDm));
  store.on('rt:read', () => forget(isDm));
  store.on('rt:notification', () => {
    forget(isNotif);
    soon(1500);
  });
  store.on('rt:requests', () => forget((key) => key === '/api/me/requests' || isNotif(key)));
  // Retour dans l'application (ou connexion revenue) : tout est remis à jour aussitôt
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastActive = Date.now();
      round();
    }
  });
  addEventListener('online', () => round());
  document.addEventListener('pointerdown', onPointer, { capture: true, passive: true });
}

// Conversation lue d'avance (messages.js), null sinon
export const keptThread = (username) => keptData(`/api/conversations/${enc(username)}`);
// Groupe lu d'avance (groups.js), null sinon
export const keptGroup = (id) => keptData(`/api/groups/${id}`);

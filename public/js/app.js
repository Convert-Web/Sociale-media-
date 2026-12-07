// Point d'entrée : routage, coquille de l'application (barre du bas sur téléphone, barre latérale
// sur ordinateur), connexion à la demande, temps réel.
import { api, enc, newScreen, forgetServed } from './api.js';
import { startPrefetch } from './prefetch.js';
import { store, connectRealtime, disconnectRealtime } from './store.js';
import { navigate, setRenderer, compile, popLayer, closeLayers } from './router.js';
import { h, icon, avatar, spinner, emptyState, closeModal, closeModals, modalOpen, closeMenu, toast, popMenu, logoMark, modal, syncThemeColor } from './dom.js';
import { openSheet, closeSheet, sheetOpen } from './components/sheet.js';
import { installFormValidation } from './forms.js';
import { trackPage, cookieBanner } from './components/cookies.js';
import { prefetchReels, unlockPlayer, clearUpcoming } from './components/video.js';
import { startUpdateChecks, updateOnNavigation } from './update.js';
import { registerServiceWorker, syncPush } from './push.js';
import { startInAppNotifications } from './notify.js';
import { editPost } from './components/postedit.js';
import { homeView, videoView, friendsView } from './views/home.js';
import { exploreView } from './views/explore.js';
import { actuView } from './views/actu.js';
import { subjectView, todaySubject } from './views/subject.js';
import { searchView } from './views/search.js';
import { profileView } from './views/profile.js';
import { tagView, soundView } from './views/collections.js';
import { inboxView, activityView } from './views/inbox.js';
import { messagesView } from './views/messages.js';
// Écrans plus rarement ouverts (caméra, LIVE, portefeuille, studio, administration) : chargés au
// moment où on les ouvre. La première visite (page d'entrée, fil) télécharge moins de code ;
// le téléphone les garde ensuite (sw.js).
const lazy = (load, name) => async (ctx) => (await load())[name](ctx);
const createView = lazy(() => import('./views/create.js'), 'createView');
const liveListView = lazy(() => import('./views/live.js'), 'liveListView');
const liveRoomView = lazy(() => import('./views/live.js'), 'liveRoomView');
const walletView = lazy(() => import('./views/wallet.js'), 'walletView');
const studioView = lazy(() => import('./views/studio.js'), 'studioView');
const recapView = lazy(() => import('./views/recap.js'), 'recapView');
import { settingsView, getTheme, setTheme } from './views/settings.js';
const adminView = lazy(() => import('./views/admin.js'), 'adminView');
import { loginView, signupView, forgotView, resetView, logout } from './views/auth.js';
import { welcomeView } from './views/onboarding.js';
import { landingView } from './views/landing.js';
import { installButton } from './install.js';
import { legalView } from './views/legal.js';
import { helpView, rulesView } from './views/help.js';

// Pas de zoom (comme une application) : pincement et double toucher désactivés
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1 && !e.target.closest?.('.crop-stage')) e.preventDefault();
}, { passive: false });

// layout : « feed » (plein écran sombre), « app » (page avec navigation), « bare » (sans navigation)
// access : « public » (tout le monde), « auth » (connecté), « guest » (non connecté), « admin »
const ROUTES = [
  { path: '/', view: homeView, layout: 'feed', nav: 'home' },
  { path: '/abonnements', view: homeView, layout: 'feed', nav: 'following' },
  { path: '/amis', view: friendsView, layout: 'feed', nav: 'friends' },
  { path: '/@:username/video/:id', view: videoView, layout: 'feed' },
  { path: '/p/:id', view: legacyPost, layout: 'bare' },
  { path: '/salon', view: () => navigate('/', { replace: true }), layout: 'bare' },
  { path: '/videos', view: () => navigate('/', { replace: true }), layout: 'bare' },
  { path: '/explorer', view: exploreView, layout: 'app', nav: 'explore' },
  { path: '/actu', view: actuView, layout: 'app', nav: 'actu' },
  { path: '/actu/:id', view: actuView, layout: 'app', nav: 'actu' },
  { path: '/sujet', view: subjectView, layout: 'app', nav: 'home', access: 'auth' },
  { path: '/sujet/:id', view: subjectView, layout: 'app', nav: 'home', access: 'auth' },
  { path: '/recherche', view: searchView, layout: 'app', nav: 'explore' },
  { path: '/tag/:tag', view: tagView, layout: 'app', nav: 'explore' },
  { path: '/son/:id', view: soundView, layout: 'app', nav: 'explore' },
  { path: '/live', view: liveListView, layout: 'app', nav: 'live' },
  { path: '/live/:username', view: liveRoomView, layout: 'bare' },
  { path: '/@:username', view: profileView, layout: 'app', nav: 'profile' },
  { path: '/boite', view: inboxView, layout: 'app', nav: 'inbox', access: 'auth' },
  { path: '/activite', view: activityView, layout: 'app', nav: 'inbox', access: 'auth' },
  { path: '/messages', view: messagesView, layout: 'app', nav: 'messages', access: 'auth', wide: true },
  { path: '/messages/groupe/:id', view: messagesView, layout: 'app', nav: 'messages', access: 'auth', wide: true },
  { path: '/messages/:username', view: messagesView, layout: 'app', nav: 'messages', access: 'auth', wide: true },
  { path: '/creer', view: createView, layout: 'bare', access: 'auth' },
  { path: '/recap', view: recapView, layout: 'bare', access: 'auth' },
  { path: '/portefeuille', view: walletView, layout: 'app', nav: 'more', access: 'auth' },
  { path: '/studio', view: studioView, layout: 'app', nav: 'more', access: 'auth' },
  { path: '/reglages', view: settingsView, layout: 'app', nav: 'more', access: 'auth' },
  { path: '/reglages/:section', view: settingsView, layout: 'app', nav: 'more', access: 'auth' },
  { path: '/admin', view: adminView, layout: 'app', nav: 'more', access: 'admin', wide: true },
  { path: '/bienvenue', view: welcomeView, layout: 'bare', access: 'auth' },
  { path: '/rejoindre', view: landingView, layout: 'bare', access: 'guest' },
  { path: '/connexion', view: loginView, layout: 'bare', access: 'guest' },
  { path: '/inscription', view: signupView, layout: 'bare', access: 'guest' },
  { path: '/mot-de-passe-oublie', view: forgotView, layout: 'bare', access: 'guest' },
  { path: '/reinitialiser', view: resetView, layout: 'bare' },
  { path: '/aide', view: helpView, layout: 'auto', nav: 'more' },
  { path: '/regles', view: rulesView, layout: 'auto', nav: 'more' },
  { path: '/cgu', view: legalView, layout: 'auto', page: 'cgu' },
  { path: '/cgv', view: legalView, layout: 'auto', page: 'cgv' },
  { path: '/rgpd', view: legalView, layout: 'auto', page: 'confidentialite' },
  { path: '/confidentialite', view: legalView, layout: 'auto', page: 'confidentialite' },
  { path: '/mentions-legales', view: legalView, layout: 'auto', page: 'mentions-legales' },
].map((r) => ({ access: 'public', ...r, ...compile(r.path) }));

// Ancien lien de publication (/p/123) : redirigé vers l'adresse de la vidéo
async function legacyPost(ctx) {
  try {
    const { post } = await api.get(`/api/posts/${Number(ctx.params.id)}`);
    navigate(`/@${post.author.username}/video/${post.id}`, { replace: true });
  } catch {
    navigate('/', { replace: true });
  }
  return h('div', { class: 'boot' }, spinner());
}

const appEl = document.getElementById('app');

// ---------------------------------------------------------------------------
// Titre de l'onglet (avec compteur de non-lus)
// ---------------------------------------------------------------------------
let baseTitle = 'AURUM';
// Appli installée (écran d'accueil, Dock du Mac) : le système affiche déjà « AURUM » devant le titre
// (« AURUM - Inscription — AURUM ») : on ne le répète pas
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function paintTitle() {
  const c = store.counters;
  const n = store.user ? (c.notifications || 0) + (c.messages || 0) + (c.requests || 0) : 0;
  const title = installed() ? baseTitle.replace(/\s+—\s+AURUM$/, '') || 'AURUM' : baseTitle;
  document.title = n ? `(${n > 99 ? '99+' : n}) ${title}` : title;
}
store.on('counters', paintTitle);

// ---------------------------------------------------------------------------
// Connexion demandée pour une action (J'aime, commenter, suivre…)
// ---------------------------------------------------------------------------
function openLoginSheet(reason) {
  const here = location.pathname + location.search;
  const go = (path) => {
    closeSheet();
    closeModals();
    navigate(`${path}?suite=${enc(here)}`);
  };
  const body = h(
    'div',
    { class: 'login-sheet' },
    h('div', { class: 'login-logo' }, logoMark()),
    h('p', null, reason || 'Connecte-toi pour continuer.'),
    h('p', { class: 'muted small' }, 'Suis des créateurs, aime des vidéos, commente et crée les tiennes.'),
    h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', onclick: () => go('/inscription') }, 'Créer un compte'),
    h('button', { type: 'button', class: 'btn btn-ghost btn-lg btn-block', onclick: () => go('/connexion') }, 'J’ai déjà un compte'),
  );
  // Une feuille ou une fenêtre est déjà ouverte (commentaires, liste d'abonnés…) : l'invitation
  // passe par-dessus, sans la fermer
  if (sheetOpen() || modalOpen()) modal('Connecte-toi à AURUM', h('div', { class: 'modal-body' }, body), { stack: true });
  else openSheet({ title: 'Connecte-toi à AURUM', body });
}
document.addEventListener('vibz:login', (e) => openLoginSheet(e.detail?.reason));
document.addEventListener('vibz:edit-post', (e) => editPost(e.detail));

const wordmark = () => h('a', { href: '/', class: 'brand', 'aria-label': 'AURUM, accueil' }, logoMark(34), h('span', { class: 'brand-name' }, 'AURUM'));

// Apparence sans compte : le choix est gardé dans ce navigateur
function themePicker() {
  const current = getTheme();
  const opt = (v, label, ic) => h('label', { class: 'set-row' }, h('span', { class: 'set-ic' }, icon(ic)), h('span', { class: 'set-text' }, label), h('input', { type: 'radio', name: 'theme-guest', value: v, checked: current === v, onchange: () => { setTheme(v); toast('Apparence enregistrée'); } }));
  modal('Apparence', h('div', { class: 'modal-body' }, h('div', { class: 'set-card' }, opt('system', 'Comme l’appareil', 'sliders'), opt('light', 'Clair', 'sun'), opt('dark', 'Sombre', 'moon')), h('p', { class: 'muted small' }, 'Le fil des vidéos reste toujours sombre, pour mieux les voir.')));
}

// ---------------------------------------------------------------------------
// Coquille
// ---------------------------------------------------------------------------
function buildShell() {
  const unsub = [];
  const navEls = new Map();
  const badges = { inbox: [], messages: [], activity: [] };
  const register = (key, el) => {
    if (!navEls.has(key)) navEls.set(key, []);
    navEls.get(key).push(el);
    return el;
  };
  const badge = (kind) => {
    const b = h('span', { class: 'badge-count', hidden: true });
    badges[kind].push(b);
    return b;
  };
  const me = () => store.user;
  const profileHref = () => (me() ? `/@${me().username}` : '/connexion');
  const guard = (e, reason) => {
    if (me()) return false;
    e.preventDefault();
    openLoginSheet(reason);
    return true;
  };

  // Barre latérale (ordinateur)
  const search = h('input', { class: 'input', type: 'search', placeholder: 'Rechercher', 'aria-label': 'Rechercher' });
  const searchForm = h('form', { class: 'side-search', onsubmit: (e) => { e.preventDefault(); const q = search.value.trim(); navigate(q ? `/recherche?q=${enc(q)}` : '/recherche'); search.value = ''; } }, icon('search'), search);
  const side = (key, href, ic, icOn, label, extra = {}) => register(key, h('a', { href, class: 'side-link', onclick: extra.onclick }, h('span', { class: 'side-ic' }, h('span', { class: 'ic-off' }, icon(ic)), h('span', { class: 'ic-on' }, icon(icOn || ic)), extra.badge || null), h('span', { class: 'side-label' }, label)));
  const sideAvatar = h('span', { class: 'side-ic side-avatar' });
  const profileLink = register('profile', h('a', { href: profileHref(), class: 'side-link' }, sideAvatar, h('span', { class: 'side-label' }, 'Profil')));
  const sideAccount = h('div', { class: 'side-account' });
  const moreBtn = register('more', h('button', { type: 'button', class: 'side-link' }, h('span', { class: 'side-ic' }, icon('moreH')), h('span', { class: 'side-label' }, 'Plus')));
  moreBtn.addEventListener('click', () => {
    const items = [
      me() && { icon: 'wallet', label: 'Portefeuille', action: () => navigate('/portefeuille') },
      me() && { icon: 'creator', label: 'Studio créateur', action: () => navigate('/studio') },
      me() && { icon: 'settings', label: 'Réglages et confidentialité', action: () => navigate('/reglages') },
      me()?.isAdmin && { icon: 'shield', label: 'Administration', action: () => navigate('/admin') },
      { icon: 'help', label: 'Aide', action: () => navigate('/aide') },
      { icon: 'moon', label: 'Apparence', action: () => (me() ? navigate('/reglages/apparence') : themePicker()) },
      me() && { icon: 'logout', label: 'Se déconnecter', action: logout, danger: true },
    ].filter(Boolean);
    popMenu(moreBtn, items);
  });
  const sidebar = h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Navigation principale' },
    wordmark(),
    searchForm,
    side('home', '/', 'home', 'homeFill', 'Pour toi'),
    side('actu', '/actu', 'newspaper', 'newspaper', 'Actu'),
    side('explore', '/explorer', 'compass', 'compass', 'Explorer'),
    side('following', '/abonnements', 'userCheck', 'userCheck', 'Abonnements', { onclick: (e) => guard(e, 'Connecte-toi pour voir les vidéos des comptes que tu suis.') }),
    side('friends', '/amis', 'friends', 'friendsFill', 'Amis', { onclick: (e) => guard(e, 'Connecte-toi pour voir tes amis.') }),
    side('live', '/live', 'live', 'live', 'LIVE'),
    side('messages', '/messages', 'send', 'send', 'Messages', { badge: badge('messages'), onclick: (e) => guard(e, 'Connecte-toi pour envoyer des messages.') }),
    side('inbox', '/activite', 'bell', 'bellRing', 'Activité', { badge: badge('activity'), onclick: (e) => guard(e, 'Connecte-toi pour voir ton activité.') }),
    side('create', '/creer', 'plus', 'plus', 'Créer', { onclick: (e) => guard(e, 'Connecte-toi pour publier une vidéo.') }),
    profileLink,
    installButton((open) => h('button', { type: 'button', class: 'side-link', onclick: open }, h('span', { class: 'side-ic' }, icon('download')), h('span', { class: 'side-label' }, 'Installer l’appli'))),
    moreBtn,
    sideAccount,
    h('footer', { class: 'side-foot' }, h('a', { href: '/aide' }, 'Aide'), h('a', { href: '/regles' }, 'Règles'), h('a', { href: '/cgu' }, 'CGU'), h('a', { href: '/cgv' }, 'CGV'), h('a', { href: '/confidentialite' }, 'Confidentialité'), h('a', { href: '/mentions-legales' }, 'Mentions légales'), h('span', null, `© ${new Date().getFullYear()} AURUM`)),
  );

  // Barre du bas (téléphone)
  const tabAvatar = h('span', { class: 'tab-ic tab-avatar' });
  const tab = (key, href, ic, icOn, label, extra = {}) =>
    register(key, h('a', { href, class: 'tab', onclick: extra.onclick }, h('span', { class: 'tab-ic' }, h('span', { class: 'ic-off' }, icon(ic)), h('span', { class: 'ic-on' }, icon(icOn)), extra.badge || null), h('span', { class: 'tab-label' }, label)));
  // Accueil : actif aussi sur « Amis » et « Abonnements » (onglets du haut du fil)
  const homeTab = tab('home', '/', 'home', 'homeFill', 'Accueil', { onclick: () => unlockPlayer() });
  register('friends', homeTab);
  register('following', homeTab);
  const tabbar = h(
    'nav',
    { class: 'tabbar', 'aria-label': 'Navigation' },
    homeTab,
    tab('actu', '/actu', 'newspaper', 'newspaper', 'Actu'),
    h('a', { href: '/creer', class: 'tab tab-create', 'aria-label': 'Créer', onclick: (e) => guard(e, 'Connecte-toi pour publier une vidéo.') }, h('span', { class: 'create-btn' }, icon('plus'))),
    register('messages', tab('inbox', '/boite', 'inbox', 'inboxFill', 'Boîte', { badge: badge('inbox'), onclick: (e) => guard(e, 'Connecte-toi pour voir tes messages et ton activité.') })),
    register('profile', h('a', { href: profileHref(), class: 'tab tab-profile', onclick: (e) => guard(e, 'Connecte-toi pour voir ton profil.') }, tabAvatar, h('span', { class: 'tab-label' }, 'Profil'))),
  );
  // Un toucher sur l'onglet « Profil » quand on a déjà un compte : son profil
  const paintMe = () => {
    const u = me();
    tabAvatar.replaceChildren(u ? avatar(u, 'xs') : icon('user'));
    sideAvatar.replaceChildren(u ? avatar(u, 'xs') : icon('user'));
    for (const el of navEls.get('profile')) el.setAttribute('href', profileHref());
    sideAccount.replaceChildren(
      u
        ? h('a', { href: `/@${u.username}`, class: 'side-me' }, avatar(u, 'sm'), h('span', null, h('b', null, u.displayName), h('small', null, `@${u.username}`)))
        : h('div', { class: 'side-login' }, h('p', null, 'Connecte-toi pour suivre des créateurs, aimer des vidéos et voir les commentaires.'), h('a', { href: '/connexion', class: 'btn btn-primary btn-block' }, 'Se connecter')),
    );
  };
  paintMe();
  unsub.push(store.on('user', paintMe));

  const main = h('main', { class: 'main', id: 'main' });
  const el = h('div', { class: 'shell' }, sidebar, main, tabbar);

  const paintBadges = (c) => {
    const values = { inbox: (c.notifications || 0) + (c.requests || 0) + (c.messages || 0), messages: c.messages || 0, activity: (c.notifications || 0) + (c.requests || 0) };
    for (const kind of Object.keys(badges)) {
      for (const b of badges[kind]) {
        const v = values[kind] || 0;
        b.hidden = !v || !store.user;
        b.textContent = v > 99 ? '99+' : String(v);
      }
    }
  };
  paintBadges(store.counters);
  unsub.push(store.on('counters', paintBadges));

  return {
    el,
    main,
    setActive(key) {
      // Un même onglet peut servir plusieurs clés (Accueil : fil, Abonnements, Amis)
      const on = new Set(navEls.get(key) || []);
      for (const els of navEls.values()) for (const x of els) x.classList.toggle('active', on.has(x));
    },
    destroy() {
      unsub.forEach((fn) => fn());
    },
  };
}

// ---------------------------------------------------------------------------
// Rendu des routes
// ---------------------------------------------------------------------------
// Pages ouvertes sans compte : l'entrée, la connexion et l'inscription, l'aide et les pages légales
const SHARED_VIDEO = /^\/@[^/]+\/video\/\d+\/?$/;
const OPEN_PATHS = new Set(['/rejoindre', '/connexion', '/inscription', '/mot-de-passe-oublie', '/reinitialiser', '/aide', '/regles', '/cgu', '/cgv', '/rgpd', '/confidentialite', '/mentions-legales']);

let shell = null;
let renderToken = 0;
let cleanups = [];
let lastLocation = '';
const scrollPos = new Map();
try {
  history.scrollRestoration = 'manual';
} catch {
  /* navigateur ancien */
}

function errorView(err) {
  return h('div', { class: 'page' }, emptyState('alert', 'Un contretemps', err?.message || 'Une erreur est survenue.', h('button', { class: 'btn btn-ghost', onclick: () => location.reload() }, 'Recharger')));
}

function notFoundView(ctx) {
  ctx.title = 'Page introuvable — AURUM';
  return h('section', { class: 'nf' },
    logoMark(44),
    h('p', { class: 'nf-code' }, 'Erreur 404'),
    h('h1', null, 'Cette page n’existe pas.'),
    h('p', null, 'Le lien est peut-être incomplet, ou la page a été retirée.'),
    h('a', { href: '/', class: 'btn btn-lg nf-home' }, store.user ? 'Retour à l’accueil' : 'Découvrir AURUM'));
}

function match(pathname) {
  for (const r of ROUTES) {
    const m = r.re.exec(pathname);
    if (m) {
      const params = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch {
          params[k] = m[i + 1];
        }
      });
      return { route: r, params };
    }
  }
  return { route: null, params: {} };
}

// Cadre qui défile : la zone principale de l'application, ou toute la page (connexion, création…)
const scroller = () => (shell?.main?.isConnected ? shell.main : appEl);
// Retour en arrière : la position est retrouvée, même si le contenu arrive un peu après (grilles)
function restoreScroll(target) {
  const el = scroller();
  const token = renderToken;
  let tries = 0;
  let userMoved = false;
  const stop = () => (userMoved = true);
  el.addEventListener('wheel', stop, { once: true, passive: true });
  el.addEventListener('touchstart', stop, { once: true, passive: true });
  const attempt = () => {
    if (userMoved || token !== renderToken || !el.isConnected) return;
    el.scrollTop = target;
    if (Math.abs(el.scrollTop - target) < 2 || ++tries > 30) return;
    setTimeout(attempt, 150);
  };
  requestAnimationFrame(attempt);
}

async function render(opts = {}) {
  // Nouvelle version prête : l'écran demandé s'ouvre directement dans la nouvelle version
  if (window.__vibzStarted && updateOnNavigation()) return;
  const token = ++renderToken;
  closeModals();
  closeMenu();
  closeSheet();
  closeLayers(); // stories, photo agrandie… restées ouvertes
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch (err) {
      console.error(err);
    }
  }
  newScreen();

  const url = new URL(location.href);
  if (lastLocation && !opts.same) scrollPos.set(lastLocation, scroller().scrollTop);
  if (scrollPos.size > 60) scrollPos.delete(scrollPos.keys().next().value);
  lastLocation = url.pathname + url.search;
  const { route, params } = match(url.pathname);
  const u = store.user;
  const here = url.pathname + url.search;

  // Sans compte : d'abord la page d'entrée (créer un compte ou se connecter), puis la page voulue.
  // Exception : une vidéo partagée par un lien se regarde tout de suite (avec « Rejoindre AURUM »)
  // Adresse inconnue : la page 404, avec ou sans compte (pas la page d'entrée)
  if (route && !u && !OPEN_PATHS.has(url.pathname) && !SHARED_VIDEO.test(url.pathname)) return navigate(here === '/' ? '/rejoindre' : `/rejoindre?suite=${enc(here)}`, { replace: true });

  if (route) {
    if (route.access === 'guest' && u) return navigate(url.searchParams.get('suite') || '/', { replace: true });
    if ((route.access === 'auth' || route.access === 'admin') && !u) return navigate(`/rejoindre?suite=${enc(here)}`, { replace: true });
    if (route.access === 'admin' && !u.isAdmin) {
      toast('Cette page est réservée à l’administration.', 'error');
      return navigate('/', { replace: true });
    }
  }

  // Aide et pages légales : dans l'application avec un compte, en page simple sans
  const layout = !route || route.layout === 'auto' ? (u ? 'app' : 'bare') : route.layout;
  const mine = [];
  const ctx = { params, query: url.searchParams, route, pop: Boolean(opts.pop), title: null, description: null, onCleanup: (fn) => typeof fn === 'function' && mine.push(fn) };

  let container;
  if (layout === 'app' || layout === 'feed') {
    if (!shell) shell = buildShell();
    if (appEl.firstElementChild !== shell.el) appEl.replaceChildren(shell.el);
    const own = route?.nav === 'profile' && u && params.username?.toLowerCase() === u.username.toLowerCase();
    shell.setActive(route?.nav === 'profile' && !own ? null : route?.nav);
    shell.el.classList.toggle('is-feed', layout === 'feed');
    shell.el.classList.toggle('wide', Boolean(route?.wide));
    container = shell.main;
    if (!opts.same) container.replaceChildren(h('div', { class: 'page-loading' }, spinner()));
  } else {
    shell?.destroy();
    shell = null;
    container = appEl;
  }

  let el;
  try {
    el = route ? await route.view(ctx) : notFoundView(ctx);
  } catch (err) {
    console.error(err);
    el = errorView(err);
  }
  if (token !== renderToken) {
    mine.forEach((fn) => fn());
    return;
  }
  cleanups = mine;
  if (!el) return;
  const back = opts.pop ? scrollPos.get(lastLocation) : undefined;
  container.replaceChildren(el);
  document.documentElement.classList.remove('boot-dark');
  if (back) restoreScroll(back);
  else if (location.hash) setTimeout(() => document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView(), 50);
  else if (!opts.same) scroller().scrollTop = 0;
  baseTitle = ctx.title || 'AURUM';
  paintTitle();
  if (window.__vibzStarted && url.pathname !== '/rejoindre') cookieBanner();
  const desc = document.querySelector('meta[name="description"]');
  if (desc && ctx.description) desc.content = ctx.description;
  if (!opts.same) trackPage(route ? route.path : '404');
}

// ---------------------------------------------------------------------------
// Liens internes, historique, session
// ---------------------------------------------------------------------------
installFormValidation();
syncThemeColor();
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', syncThemeColor);

const offlineBar = h('div', { class: 'offline-bar', role: 'status', hidden: navigator.onLine !== false }, icon('wifiOff', 'icon-sm'), 'Hors connexion');
document.body.append(offlineBar);
addEventListener('offline', () => (offlineBar.hidden = false));
addEventListener('online', () => {
  if (offlineBar.hidden) return;
  offlineBar.hidden = true;
  toast('Connexion rétablie');
});

// Erreurs JavaScript : signalées à l'administration (anonymes : message, modèle de page, appareil)
{
  let sent = 0;
  const seen = new Set();
  const report = (message, stack) => {
    const msg = String(message || '').slice(0, 300);
    if (!msg || sent >= 5 || seen.has(msg)) return;
    seen.add(msg);
    sent++;
    const path = match(location.pathname).route?.path || '404';
    fetch('/api/client-errors', { method: 'POST', headers: { 'x-vibz': '1', 'content-type': 'application/json' }, body: JSON.stringify({ message: msg, stack: String(stack || '').slice(0, 900), path, version: store.config?.version || '' }), keepalive: true }).catch(() => {});
  };
  addEventListener('error', (e) => report(e.message, e.error?.stack));
  addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r && typeof r === 'object' && 'status' in r) return;
    report(r?.message || String(r), r?.stack);
  });
}

document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) return;
  if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
  e.preventDefault();
  unlockPlayer(); // le lecteur vidéo garde le son pour la suite de la visite
  // Toucher l'onglet de l'écran déjà ouvert (Accueil…) : l'écran se rafraîchit lui-même
  if (url.pathname === location.pathname && url.search === location.search) {
    const again = new CustomEvent('vibz:again', { cancelable: true });
    document.dispatchEvent(again);
    if (again.defaultPrevented) return;
    forgetServed();
  }
  navigate(url.pathname + url.search + url.hash);
});

window.addEventListener('vibz:url', () => {
  lastLocation = location.pathname + location.search;
});

window.addEventListener('popstate', () => {
  // Bouton retour avec une fenêtre ouverte : seule la fenêtre se ferme
  if (popLayer()) return;
  if (location.pathname + location.search === lastLocation) return;
  render({ pop: true });
});

// Session expirée pendant la visite : on repasse en visiteur, et on propose de se reconnecter
window.addEventListener('vibz:auth', async (e) => {
  if (e.detail?.status !== 401) return;
  if (store.user) {
    disconnectRealtime();
    await store.refresh().catch(() => store.setUser(null));
    if (!store.user) {
      // Compte suspendu pendant la visite : on dit pourquoi
      toast(e.detail.code === 'BANNED' ? e.detail.message : 'Ta session a expiré. Reconnecte-toi.', e.detail.code === 'BANNED' ? 'error' : 'ok');
      render({ same: true });
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMenu();
    closeModal();
  }
});

// Après connexion ou déconnexion : temps réel, notifications, fil
store.on('user', (u) => {
  if (u) {
    connectRealtime();
    syncPush();
    keepStorage();
  } else {
    disconnectRealtime();
    clearUpcoming(); // les vidéos « À suivre » étaient celles de ce compte
  }
});

// Vidéos gardées sur le téléphone (sw.js) : le navigateur est prié de ne pas les effacer
function keepStorage() {
  try {
    navigator.storage?.persisted?.().then((done) => !done && navigator.storage.persist?.()).catch(() => {});
  } catch {
    /* non pris en charge */
  }
}

setRenderer(render);

(async function boot() {
  // Déjà connecté sur ce téléphone : l'application s'affiche tout de suite avec la dernière
  // session connue (le fil démarre sur les vidéos « À suivre », déjà sur le téléphone) ; le
  // serveur confirme pendant ce temps. Sinon : on attend sa réponse.
  const instant = store.restore();
  const confirmed = store.refresh();
  if (!instant) {
    try {
      await confirmed;
    } catch (err) {
      document.documentElement.classList.remove('boot-dark');
      appEl.replaceChildren(errorView(err));
      return;
    }
  }
  // Les premières vidéos de « Pour toi » et le Sujet du jour se préparent pendant le rendu
  if (location.pathname === '/' && store.user) prefetchReels();
  if (store.user) todaySubject();
  registerServiceWorker();
  window.__vibzStarted = true;
  startUpdateChecks();
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && typeof e.data.url === 'string') {
      const url = new URL(e.data.url, location.origin);
      if (url.origin === location.origin) navigate(url.pathname + url.search);
    }
    // Notification du téléphone arrivée pendant que l'application est ouverte : bannière et son
    if (e.data?.type === 'push' && e.data.data) store.emit('notify:push', { data: e.data.data, shown: Boolean(e.data.shown) });
  });
  startInAppNotifications();
  const shownFor = store.user?.id || null;
  render();
  // Les autres écrans, leurs photos et le début de leurs vidéos se préparent en coulisse
  startPrefetch(confirmed);
  if (instant) {
    // Réponse du serveur : session expirée ou autre compte, l'écran est refait ; sinon rien ne bouge
    confirmed.then(() => (store.user?.id || null) !== shownFor && render({ same: true })).catch(() => {});
  }
  if (store.user) {
    connectRealtime();
    syncPush();
    keepStorage();
  }
  setTimeout(() => location.pathname !== '/rejoindre' && cookieBanner(), 2500);
})();

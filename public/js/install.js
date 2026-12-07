// Installer l'application (boutons « Installer l'appli »).
// - Android et ordinateur (Chrome, Edge, Samsung Internet…) : la vraie installation du navigateur.
//   Un toucher ouvre sa fenêtre « Installer », l'appli se télécharge et rejoint l'écran d'accueil
//   (ou les applications de l'ordinateur). Le navigateur la propose très tôt : js/boot.js la garde.
// - iPhone et iPad : Apple n'autorise aucun téléchargement en dehors de l'App Store ; AURUM
//   s'installe par « Sur l'écran d'accueil ». Guide pas à pas, selon le navigateur.
// - Navigateurs intégrés aux applis (Instagram, TikTok, Snapchat…) : rien ne s'y installe, le
//   guide explique comment rouvrir AURUM dans le vrai navigateur.
import { h, icon, toast, copyWithToast } from './dom.js';
import { openSheet, closeSheet } from './components/sheet.js';

const ua = navigator.userAgent;
const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ipad = ios && !/iPhone|iPod/.test(ua);
const android = /Android/i.test(ua);
const phone = ios || android;
// Navigateur d'une appli : jetons connus, WebView d'Android, WebView d'iOS (sans « Safari/ »)
const inApp = /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Snapchat|musical_ly|TikTok|BytedanceWebview|LinkedInApp|Pinterest|\bLine\//.test(ua) || (android && /; wv\)/.test(ua)) || (ios && !/Safari\//.test(ua));
const safariVersion = Number(/Version\/(\d+)/.exec(ua)?.[1] || 0);
const iosSafari = ios && !inApp && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|YaBrowser|GSA\/|DuckDuckGo|Ddg\//.test(ua);
const iosChrome = ios && !inApp && /CriOS/.test(ua);
const macSafari = !ios && /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg\/|Firefox/.test(ua);
// Chrome, Edge, Opera, Samsung Internet… : installation directe possible
const chromium = 'onbeforeinstallprompt' in window;

// Déjà installée mais ouverte dans le navigateur (Chrome, Edge) : le navigateur le dit, grâce à
// « related_applications » du manifeste
let installedElsewhere = false;
navigator.getInstalledRelatedApps?.()
  .then((apps) => {
    if (!apps?.some((a) => a.platform === 'webapp')) return;
    installedElsewhere = true;
    document.dispatchEvent(new Event('vibz:install'));
  })
  .catch(() => {});

// Déjà installée : ouverte depuis son icône (plein écran), ou installée (pendant cette visite ou avant)
export const isInstalled = () =>
  installedElsewhere ||
  window.__vibzInstalled === true ||
  navigator.standalone === true ||
  ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay'].some((m) => matchMedia(`(display-mode: ${m})`).matches);

// Le bouton a-t-il du sens ici ? (Firefox sur ordinateur, par exemple, n'installe rien)
export function canInstall() {
  if (isInstalled()) return false;
  if (phone || window.__vibzInstall || chromium) return true;
  return macSafari && safariVersion >= 17;
}

// Boutons d'installation : affichés ou cachés selon l'état (demande du navigateur, installée)
function track(el) {
  const paint = () => {
    el.hidden = !canInstall();
  };
  const on = () => {
    if (el.isConnected) el.dataset.seen = '1';
    else if (el.dataset.seen) return document.removeEventListener('vibz:install', on);
    paint();
  };
  document.addEventListener('vibz:install', on);
  paint();
  return el;
}

// Bouton prêt à placer : installButton((open) => h('button', { onclick: open }, '…'))
export const installButton = (make) => track(make(() => installApp()));
export const installHint = () => (phone ? 'Sur ton écran d’accueil, en plein écran' : 'Dans sa propre fenêtre, depuis tes applications');

// Installation demandée (geste de l'utilisateur)
export async function installApp() {
  const ev = window.__vibzInstall;
  if (!ev) return guide();
  window.__vibzInstall = null; // une demande ne sert qu'une fois
  let outcome = 'dismissed';
  try {
    await ev.prompt();
    ({ outcome } = await ev.userChoice);
  } catch {
    return guide();
  }
  document.dispatchEvent(new Event('vibz:install'));
  if (outcome === 'accepted') installing();
}

const appHead = (extra = null) =>
  h('div', { class: 'inst-app' },
    h('span', { class: 'inst-icon' }, h('img', { src: '/img/icon-192.png?v=aureole', alt: '', width: 56, height: 56 }), extra),
    h('div', null, h('b', null, 'AURUM'), h('small', null, location.host)));

// Pendant le téléchargement par le navigateur, puis « installée »
function installing() {
  const where = phone ? 'sur ton écran d’accueil' : 'dans tes applications';
  const title = h('b', { class: 'inst-state' }, 'Installation en cours…');
  const text = h('p', { class: 'inst-lead' }, `L’appli se télécharge. Elle arrive ${where} dans quelques secondes.`);
  const bar = h('div', { class: 'inst-progress', role: 'progressbar', 'aria-label': 'Installation en cours' });
  const head = appHead();
  const ok = h('button', { type: 'button', class: 'btn btn-primary btn-block', onclick: () => closeSheet() }, 'OK');
  openSheet({ title: 'Installer AURUM', body: h('div', { class: 'inst' }, head, h('div', { class: 'inst-wait' }, title, bar), text), footer: ok });
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    document.removeEventListener('vibz:installed', finish);
    if (!head.isConnected) return; // fenêtre fermée : le petit message ci-dessous suffit
    head.querySelector('.inst-icon').append(h('span', { class: 'inst-check' }, icon('check')));
    title.textContent = 'AURUM est installée';
    bar.remove();
    text.textContent = phone ? 'Retrouve-la sur ton écran d’accueil : elle s’ouvre en plein écran, comme une appli.' : 'Elle s’ouvre dans sa propre fenêtre et se trouve dans tes applications.';
  };
  if (window.__vibzInstalled) finish();
  else document.addEventListener('vibz:installed', finish);
  // Sans nouvelles du navigateur : le message reste vrai, sans barre qui tourne indéfiniment
  setTimeout(() => {
    if (done || !bar.isConnected) return;
    bar.remove();
    title.textContent = 'Installation lancée';
  }, 20000);
}

// Icône en ligne, comme le bouton à toucher
const glyph = (name) => h('span', { class: 'inst-glyph' }, icon(name, 'icon-sm'));
const dots = (s) => h('span', { class: 'inst-glyph inst-dots' }, s);

function steps() {
  const add = [['Choisis « Sur l’écran d’accueil » ', glyph('plusSquare')], 'Fais défiler la liste si besoin.'];
  const confirm = [['Touche « Ajouter »'], 'L’icône d’AURUM arrive sur ton écran d’accueil : l’appli s’ouvre en plein écran.'];
  if (inApp) {
    return {
      lead: 'Les liens ouverts depuis Instagram, TikTok ou Snapchat s’affichent dans leur propre navigateur, où rien ne s’installe.',
      list: [
        [['Ouvre le menu ', dots(ios ? '•••' : '⋮')], 'En général en haut à droite de l’écran.'],
        [[ios ? 'Choisis « Ouvrir dans Safari »' : 'Choisis « Ouvrir dans Chrome »'], 'Ou « Ouvrir dans le navigateur ».'],
        [['Touche à nouveau « Installer l’appli »'], null],
      ],
      note: 'Tu peux aussi copier le lien et le coller dans ton navigateur.',
      copy: true,
    };
  }
  if (iosSafari) {
    const where = safariVersion >= 26 ? ['Tu ne le vois pas ? Touche d’abord ', dots('•••'), ' à côté de l’adresse.'] : ipad ? 'En haut à droite de Safari.' : 'En bas de l’écran, dans la barre de Safari.';
    return { list: [[['Touche le bouton Partager ', glyph('share')], where], add, confirm] };
  }
  if (ios) {
    return {
      list: [[['Touche le bouton Partager ', glyph('share')], iosChrome ? 'Dans la barre d’adresse de Chrome.' : 'Dans le menu de ton navigateur.'], add, confirm],
      note: 'Tu ne trouves pas « Sur l’écran d’accueil » ? Ouvre AURUM dans Safari.',
    };
  }
  if (android) {
    return {
      list: [
        [['Ouvre le menu du navigateur ', dots('⋮')], 'En haut à droite (≡ en bas dans Samsung Internet).'],
        [['Choisis « Ajouter à l’écran d’accueil »'], 'Ou « Installer l’application », selon le navigateur.'],
        [['Confirme avec « Installer »'], 'L’appli se télécharge et rejoint ton écran d’accueil.'],
      ],
      note: 'Déjà installée ? Ouvre AURUM depuis son icône.',
    };
  }
  if (macSafari) {
    return {
      list: [
        [['Ouvre le menu « Fichier »'], 'Dans la barre des menus, en haut de l’écran.'],
        [['Choisis « Ajouter au Dock »'], null],
        [['Clique sur « Ajouter »'], 'AURUM rejoint ton Dock et s’ouvre dans sa propre fenêtre.'],
      ],
    };
  }
  return {
    list: [
      [['Clique sur l’icône d’installation ', glyph('download')], ['À droite de la barre d’adresse. Sinon : menu ', dots('⋮'), ' du navigateur, puis « Installer AURUM ».']],
      [['Clique sur « Installer »'], 'AURUM s’ouvre dans sa propre fenêtre et rejoint tes applications.'],
    ],
    note: 'Déjà installée ? Ouvre-la depuis tes applications.',
  };
}

// Guide pas à pas (pas d'installation directe ici)
function guide() {
  const g = steps();
  const body = h('div', { class: 'inst' },
    appHead(),
    g.lead ? h('p', { class: 'inst-lead' }, g.lead) : null,
    h('ol', { class: 'inst-steps' }, g.list.map(([title, detail], i) =>
      h('li', null, h('span', { class: 'inst-num' }, String(i + 1)), h('div', null, h('b', null, ...title), detail ? h('small', null, ...[].concat(detail)) : null)))),
    g.note ? h('p', { class: 'inst-note' }, g.note) : null);
  const done = h('button', { type: 'button', class: 'btn btn-primary btn-block', onclick: () => closeSheet() }, 'J’ai compris');
  const copy = h('button', { type: 'button', class: 'btn btn-primary btn-block', onclick: () => copyWithToast(location.href, 'Lien copié') }, icon('copy', 'icon-sm'), 'Copier le lien');
  const footer = h('div', { class: 'inst-foot' }, g.copy ? copy : done);
  openSheet({ title: 'Installer AURUM', body, footer });
  // Le navigateur propose l'installation pendant la lecture du guide : un seul toucher suffit
  const ready = () => {
    if (!body.isConnected) return document.removeEventListener('vibz:install', ready);
    if (!window.__vibzInstall || footer.querySelector('.inst-now')) return;
    footer.prepend(h('button', { type: 'button', class: 'btn btn-primary btn-block inst-now', onclick: () => installApp() }, icon('download', 'icon-sm'), 'Installer maintenant'));
    done.className = 'btn btn-ghost btn-block';
    done.textContent = 'Plus tard';
  };
  document.addEventListener('vibz:install', ready);
}

// Installée depuis le menu du navigateur (sans passer par le bouton) : on le dit simplement
document.addEventListener('vibz:installed', () => {
  if (!document.querySelector('.inst')) toast('AURUM est installée');
});

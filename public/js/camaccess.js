// Accès à la caméra et au micro. La question « Autoriser ? » vient du navigateur, pas d'AURUM :
// - Chrome (Android) retient « Autoriser » pour toujours. Il redemande seulement si l'on a choisi
//   « cette fois-ci », ou si Android est réglé sur « Demander à chaque fois » pour Chrome.
// - Safari (iPhone) repose la question à chaque visite, et quand la caméra n'a pas servi depuis
//   une minute, tant que le site est sur « Demander » ; « Autoriser » dans les réglages du site
//   la fait disparaître pour de bon.
// - Une appli ajoutée à l'écran d'accueil de l'iPhone ne garde pas la réponse d'une ouverture à
//   l'autre (règle d'Apple) ; seul le réglage « Autoriser » de Safari pour tous les sites s'y applique.
// Un site ne peut pas répondre « toujours » à la place de la personne : AURUM repère que la
// question revient et montre, une fois, où la régler pour de bon.
import { h, icon, modal } from './dom.js';

const ASKED = 'vibz:cam-asked'; // nombre de fois où le navigateur a posé la question
const TIP = 'vibz:cam-tip'; // l'astuce a été vue

const read = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* navigation privée : sans importance */
  }
};

// iPhone dans Safari, iPhone depuis l'écran d'accueil, Android, ou ordinateur
export function device() {
  const ua = navigator.userAgent || '';
  const apple = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (apple) return navigator.standalone === true || globalThis.matchMedia?.('(display-mode: standalone)').matches ? 'iphone-app' : 'iphone';
  if (/Android/i.test(ua)) return 'android';
  return 'other';
}

async function state(name) {
  try {
    return (await navigator.permissions.query({ name })).state;
  } catch {
    return null; // navigateur qui ne donne pas l'état de cette autorisation
  }
}

// Le navigateur va-t-il poser la question ? null quand il ne le dit pas. À lancer juste avant
// getUserMedia, sans l'attendre : la caméra s'ouvre dans le même geste (bouton « Réessayer »).
export async function willAsk({ audio = true } = {}) {
  if (!navigator.permissions?.query) return null;
  const states = await Promise.all([state('camera'), audio ? state('microphone') : 'granted']);
  if (states.includes(null)) return null;
  return states.includes('prompt');
}

// Réponse de willAsk, sans jamais bloquer la caméra si le navigateur tarde à répondre
export const askedBefore = (pending) => Promise.race([pending, new Promise((r) => setTimeout(r, 500, null))]).catch(() => null);

// Après une ouverture réussie. La question vient d'être posée si le navigateur l'annonçait et si
// l'ouverture a pris le temps d'une réponse (personne ne touche « Autoriser » en moins de 0,6 s).
// Dès la deuxième fois, le téléphone ne retient pas la réponse : on propose l'astuce, jusqu'à ce
// qu'elle ait été vue.
export function noteAsked(asked, tookMs = Infinity) {
  if (asked !== true || tookMs < 600) return false;
  const n = (Number(read(ASKED)) || 0) + 1;
  write(ASKED, String(n));
  return n >= 2 && !read(TIP);
}

// Où régler l'accès pour de bon, selon l'appareil
export function steps(dev = device(), host = location.host) {
  if (dev === 'iphone') {
    return {
      intro: 'Safari repose la question à chaque visite, et quand la caméra n’a pas servi depuis une minute. Pour qu’il ne la pose plus pour AURUM :',
      list: ['Touche l’icône à gauche de l’adresse, puis « Réglages du site web ».', 'Mets Appareil photo et Micro sur « Autoriser ».'],
      note: 'Autre façon : Réglages → Apps → Safari → Appareil photo, puis Micro → « Autoriser ». Ce réglage vaut alors pour tous les sites.',
    };
  }
  if (dev === 'iphone-app') {
    return {
      intro: 'Ouvert depuis l’écran d’accueil, AURUM ne peut pas garder ta réponse : l’iPhone repose la question à chaque ouverture, et quand la caméra n’a pas servi depuis une minute. C’est une règle d’Apple pour les sites ajoutés à l’écran d’accueil. Pour ne plus l’avoir :',
      list: ['Ouvre Réglages → Apps → Safari.', 'Appareil photo → « Autoriser », puis Micro → « Autoriser ».'],
      note: 'Ce réglage vaut pour tous les sites ouverts sur l’iPhone. Sans lui, réponds simplement « Autoriser » quand la question revient.',
    };
  }
  if (dev === 'android') {
    return {
      intro: 'Chrome retient ta réponse quand tu touches « Autoriser » (et pas l’option « cette fois-ci »). S’il redemande quand même :',
      list: [`Dans Chrome : ⋮ → Paramètres → Paramètres des sites → Appareil photo, puis Micro : autorise ${host}.`, 'Dans les Réglages du téléphone : Applications → Chrome → Autorisations → Appareil photo et Micro : « Autoriser » pendant l’utilisation de l’appli (et pas « Demander à chaque fois »).'],
      note: 'Ouvert depuis le lien d’une autre appli (messagerie, réseau social), AURUM tourne dans le navigateur de cette appli, qui oublie la réponse : ouvre-le dans Chrome.',
    };
  }
  return {
    intro: 'C’est ton navigateur qui pose la question. Pour qu’il ne la pose plus :',
    list: ['Clique sur l’icône à gauche de l’adresse.', 'Autorise la caméra et le micro pour ce site (pas seulement « cette fois »).'],
    note: '',
  };
}

export function showSteps() {
  const s = steps();
  modal('Ne plus avoir la question', h('div', { class: 'modal-body cam-steps' }, h('p', null, s.intro), h('ol', null, ...s.list.map((li) => h('li', null, li))), s.note ? h('p', { class: 'muted small' }, s.note) : null));
}

// Petite carte proposée dans la caméra quand le téléphone a reposé la question
export function askTip() {
  const card = h('div', { class: 'cam-tip', role: 'note' });
  const seen = () => {
    write(TIP, '1');
    card.remove();
  };
  card.append(
    h('span', null, h('b', null, 'Toujours cette question ?'), h('small', null, 'Règle-la une fois pour toutes.')),
    h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => { seen(); showSteps(); } }, 'Comment faire'),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Fermer', onclick: seen }, icon('x', 'icon-sm')),
  );
  return card;
}

// Accès refusé : comment le rendre, selon l'appareil
export function deniedText(dev = device(), host = location.host) {
  if (dev === 'iphone') return 'Touche « Réessayer » : Safari reposera la question. Si elle ne revient pas : icône à gauche de l’adresse → « Réglages du site web » → Appareil photo et Micro : « Autoriser ».';
  if (dev === 'iphone-app') return 'Touche « Réessayer » : l’iPhone reposera la question. Si elle ne revient pas : Réglages → Apps → Safari → Appareil photo et Micro → « Autoriser ».';
  if (dev === 'android') return `Chrome a bloqué l’accès pour ce site. Pour le rendre : ⋮ → Paramètres → Paramètres des sites → Appareil photo, puis Micro → ${host} : « Autoriser ». Touche ensuite « Réessayer ».`;
  return 'Clique sur l’icône à gauche de l’adresse, autorise la caméra et le micro, puis touche « Réessayer ».';
}

// Ce qui a empêché d'ouvrir la caméra, dit simplement
export function cameraError(err) {
  const name = err?.name || '';
  if (['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(name)) return { denied: true, title: 'Pas d’accès à la caméra', text: deniedText() };
  if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(name)) return { busy: true, title: 'Caméra occupée', text: 'Une autre appli utilise la caméra ou le micro (appel, visio…). Ferme-la, puis touche « Réessayer ».' };
  return { title: 'Aucune caméra trouvée', text: '' };
}

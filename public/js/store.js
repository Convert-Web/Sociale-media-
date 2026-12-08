// État global + bus d'événements + connexion temps réel (SSE, ou rafraîchissement régulier sur Vercel,
// complété par les évènements instantanés d'Ably quand le serveur en a la clé).
import { api, fromResponse } from './api.js';
import { openStream } from './ably.js';

const listeners = new Map();
const SESSION = 'vibz:session';
function remember(s) {
  try {
    if (s.user && s.config) localStorage.setItem(SESSION, JSON.stringify({ user: s.user, config: s.config, counters: s.counters, at: Date.now() }));
    else localStorage.removeItem(SESSION);
  } catch {
    /* stockage plein ou navigation privée : ouverture normale */
  }
}

export const store = {
  user: null,
  config: null,
  counters: { notifications: 0, messages: 0, requests: 0 },
  // Repères : dernière notification, dernier message privé et dernier message de groupe déjà vus
  // par l'application (relecture régulière) ; ce qui arrive après est annoncé (bannière et son,
  // voir notify.js)
  seen: { n: null, m: null, g: null },

  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  },
  emit(event, data) {
    for (const fn of listeners.get(event) || []) {
      try {
        fn(data);
      } catch (err) {
        console.error(err);
      }
    }
  },

  async refresh() {
    // Première fois : la session demandée par boot.js dès l'ouverture de la page
    const early = window.__vibzSession;
    window.__vibzSession = null;
    const data = early ? await fromResponse(early).catch(() => api.get('/api/session')) : await api.get('/api/session');
    this.user = data.user;
    this.config = data.config;
    if (data.counters) this.setCounters(data.counters);
    remember(this);
    this.emit('user', this.user);
    return data;
  },

  // Ouverture instantanée : la dernière session connue sur ce téléphone, affichée tout de suite
  // (le serveur la confirme juste après ; session expirée : retour à la page d'entrée)
  restore() {
    try {
      const d = JSON.parse(localStorage.getItem(SESSION) || 'null');
      if (!d?.user || !d.config || Date.now() - d.at > 30 * 86400e3) return false;
      this.user = d.user;
      this.config = d.config;
      if (d.counters) this.counters = { ...this.counters, ...d.counters };
      return true;
    } catch {
      return false;
    }
  },

  setUser(user) {
    this.user = user;
    remember(this);
    this.emit('user', user);
  },

  setCounters(c) {
    this.counters = { ...this.counters, ...c };
    this.emit('counters', this.counters);
  },

  get loggedIn() {
    return Boolean(this.user);
  },
};

let source = null;
let retryTimer = null;
let pollTimer = null;
let stream = null; // connexion Ably (rafraîchissement régulier complété par des évènements instantanés)
let pushUp = false;

// Évènements temps réel : gmessage (nouveau message de groupe), gmsgupdate (réaction, retrait),
// gread (lu par un membre), gtyping (« écrit… »), gchange (membres, nom, icône ; ajouté ou retiré)
const EVENTS = ['counters', 'notification', 'message', 'msgupdate', 'read', 'typing', 'comment', 'gmessage', 'gmsgupdate', 'gread', 'gtyping', 'gchange'];
function relay(name, data) {
  if (name === 'counters' && data) store.setCounters(data);
  store.emit(`rt:${name}`, data);
}

// Mode « rafraîchissement régulier » (hébergeurs serverless) : compteurs relus régulièrement et
// signal « rt:tick » pour que les pages ouvertes se mettent à jour.
export const isPolling = () => store.config?.realtime === 'poll';
// Évènements instantanés reçus (Ably) : les pages relisent beaucoup moins souvent
export const pushing = () => pushUp;

function setPushing(up) {
  if (pushUp === up) return;
  pushUp = up;
  store.emit('rt:push', up);
  if (pollTimer) schedule();
  // Connexion (re)ouverte : ce qui est arrivé juste avant est relu tout de suite
  if (up) poll();
}

async function poll() {
  if (document.hidden || !store.user) return;
  const before = { ...store.counters };
  try {
    const first = store.seen.n === null;
    const mark = (k) => (first ? '' : store.seen[k] ?? '');
    const { fresh, push, ...c } = await api.get(`/api/counters?n=${mark('n')}&m=${mark('m')}&g=${mark('g')}`);
    store.setCounters(c);
    // Ably refuse les envois du serveur : connexion fermée, nouvel essai dans 10 minutes
    if (push === false) stream?.pause(10 * 60e3);
    if (fresh) {
      const top = (k) => Math.max(store.seen[k] || 0, fresh.top[k] || 0);
      store.seen = { n: top('n'), m: top('m'), g: top('g') };
      if (!first && (fresh.notification || fresh.message || fresh.gmessage)) store.emit('notify:fresh', fresh);
    }
    // Ce qui est arrivé depuis le dernier tour : les pages ouvertes se mettent à jour comme avec
    // le temps réel (liste des conversations, activité, demandes d'abonnement)
    if (c.messages > (before.messages || 0)) store.emit('rt:message', { message: null });
    if (c.notifications > (before.notifications || 0)) store.emit('rt:notification', null);
    if (c.requests !== before.requests) store.emit('rt:requests', c);
  } catch {
    /* nouvel essai au prochain tour */
  }
  store.emit('rt:tick');
}

// Pages où l'on attend une réponse (boîte de réception, messages) : relecture plus fréquente.
// Renvoie la fonction qui remet le rythme normal.
let fast = 0;
export function fastPoll() {
  if (!isPolling()) return () => {};
  fast++;
  if (pollTimer) schedule();
  let undone = false;
  return () => {
    if (undone) return;
    undone = true;
    fast = Math.max(0, fast - 1);
  };
}

function onVisible() {
  if (!document.hidden) poll();
}

// Relecture immédiate (une notification du téléphone vient d'arriver, application ouverte)
export function pollNow() {
  if (isPolling() && store.user) poll();
}

// Rythme adaptatif : toutes les 15 s quand on utilise l'application, toutes les 60 s au repos ;
// avec Ably, toutes les 45 s (présence tenue à jour, filet de sécurité), le reste arrive tout seul
let lastActive = Date.now();
for (const ev of ['pointerdown', 'keydown', 'scroll']) addEventListener(ev, () => (lastActive = Date.now()), { passive: true });
function schedule() {
  clearTimeout(pollTimer);
  const idle = Date.now() - lastActive > 120000;
  pollTimer = setTimeout(async () => {
    await poll();
    if (pollTimer) schedule();
  }, pushUp ? 45000 : fast && !idle ? 5000 : idle ? 60000 : 15000);
}

export function connectRealtime() {
  if (!store.user) return;
  if (isPolling()) {
    if (pollTimer) return;
    poll(); // repères posés tout de suite : ce qui arrive ensuite est annoncé
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    // Évènements instantanés par Ably ; refusé (pas de clé, Ably en panne) : nouvel essai dans 10 minutes
    if (store.config?.push && !stream) {
      stream = openStream('/api/realtime/token', {
        onEvent: (name, data) => EVENTS.includes(name) && relay(name, data),
        onState: setPushing,
        onRefused: (err) => err.status !== 401 && stream?.pause(10 * 60e3),
      });
    }
    return;
  }
  if (source) return;
  source = new EventSource('/api/stream');
  for (const name of EVENTS) source.addEventListener(name, (e) => relay(name, JSON.parse(e.data)));
  source.onerror = () => {
    if (source?.readyState === EventSource.CLOSED) {
      source = null;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connectRealtime, 5000);
    }
  };
}

export function disconnectRealtime() {
  clearTimeout(pollTimer);
  pollTimer = null;
  stream?.close();
  stream = null;
  store.seen = { n: null, m: null, g: null };
  document.removeEventListener('visibilitychange', onVisible);
  clearTimeout(retryTimer);
  source?.close();
  source = null;
}

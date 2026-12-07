// État global + bus d'événements + connexion temps réel (SSE, ou rafraîchissement régulier sur Vercel).
import { api, fromResponse } from './api.js';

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

// Mode « rafraîchissement régulier » (hébergeurs serverless) : compteurs relus régulièrement et
// signal « rt:tick » pour que les pages ouvertes se mettent à jour.
export const isPolling = () => store.config?.realtime === 'poll';

async function poll() {
  if (document.hidden || !store.user) return;
  const before = { ...store.counters };
  try {
    const first = store.seen.n === null;
    const mark = (k) => (first ? '' : store.seen[k] ?? '');
    const { fresh, ...c } = await api.get(`/api/counters?n=${mark('n')}&m=${mark('m')}&g=${mark('g')}`);
    store.setCounters(c);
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

// Rythme adaptatif : toutes les 15 s quand on utilise l'application, toutes les 60 s au repos
let lastActive = Date.now();
for (const ev of ['pointerdown', 'keydown', 'scroll']) addEventListener(ev, () => (lastActive = Date.now()), { passive: true });
function schedule() {
  clearTimeout(pollTimer);
  const idle = Date.now() - lastActive > 120000;
  pollTimer = setTimeout(async () => {
    await poll();
    if (pollTimer) schedule();
  }, fast && !idle ? 5000 : idle ? 60000 : 15000);
}

export function connectRealtime() {
  if (!store.user) return;
  if (isPolling()) {
    if (pollTimer) return;
    poll(); // repères posés tout de suite : ce qui arrive ensuite est annoncé
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return;
  }
  if (source) return;
  source = new EventSource('/api/stream');
  const relay = (name) =>
    source.addEventListener(name, (e) => {
      const data = JSON.parse(e.data);
      if (name === 'counters') store.setCounters(data);
      store.emit(`rt:${name}`, data);
    });
  // Groupes : gmessage (nouveau message), gmsgupdate (réaction, retrait), gread (lu par un membre),
  // gtyping (« écrit… »), gchange (membres, nom, icône ; ajouté ou retiré du groupe)
  ['counters', 'notification', 'message', 'msgupdate', 'read', 'typing', 'comment', 'gmessage', 'gmsgupdate', 'gread', 'gtyping', 'gchange'].forEach(relay);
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
  store.seen = { n: null, m: null, g: null };
  document.removeEventListener('visibilitychange', onVisible);
  clearTimeout(retryTimer);
  source?.close();
  source = null;
}

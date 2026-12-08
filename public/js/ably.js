// Évènements instantanés reçus d'Ably (connexion SSE ouverte directement chez Ably, avec un jeton
// donné par le serveur, voir src/ably.js). Coupure, jeton expiré, Ably indisponible : nouvelle
// tentative, et en attendant l'application continue par la relecture régulière (onState(false)).
import { api } from './api.js';

const HIDDEN_CLOSE = 5 * 60e3; // page cachée depuis 5 minutes : connexion fermée, rouverte au retour
const RETRY = [2e3, 5e3, 10e3, 30e3, 60e3];

// path : adresse du jeton ; onEvent(nom, données) ; onState(true/false) : connexion ouverte ou non ;
// onRefused(erreur) : le serveur ne propose pas (ou plus) le temps réel ici
export function openStream(path, { onEvent, onState, onRefused } = {}) {
  let es = null;
  let closed = false;
  let up = false;
  let lastId = ''; // dernier message reçu : reprise sans perte après une coupure (2 minutes au plus)
  let lastAt = 0; // dernier signe de vie (message ou battement de cœur)
  let lastBeat = 0;
  let beatGap = 0; // écart observé entre deux battements de cœur
  let tries = 0;
  let sleeping = false;
  let retryTimer = 0;
  let renewTimer = 0;
  let hiddenTimer = 0;
  const seen = new Set(); // messages déjà reçus (une reprise peut renvoyer les derniers)

  const state = (v) => {
    if (up === v) return;
    up = v;
    try {
      onState?.(v);
    } catch (err) {
      console.error(err);
    }
  };

  function drop() {
    clearTimeout(renewTimer);
    es?.close();
    es = null;
  }

  function later() {
    if (closed || sleeping) return;
    clearTimeout(retryTimer);
    const wait = RETRY[Math.min(tries, RETRY.length - 1)] * (0.8 + Math.random() * 0.4);
    tries++;
    retryTimer = setTimeout(() => open(true), wait);
  }

  function receive(e) {
    lastAt = Date.now();
    if (e.lastEventId) lastId = e.lastEventId;
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!m?.name) return;
    if (m.id) {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      if (seen.size > 300) seen.delete(seen.values().next().value);
    }
    let data = m.data;
    if (typeof data === 'string' && String(m.encoding || '').includes('json')) {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    try {
      onEvent?.(m.name, data ?? null, m.channel);
    } catch (err) {
      console.error(err);
    }
  }

  // Erreur envoyée par Ably (jeton expiré ou refusé, canal interdit…) : la connexion est refaite
  function refused(e) {
    let info = {};
    try {
      info = JSON.parse(e.data) || {};
    } catch {
      /* erreur illisible */
    }
    drop();
    state(false);
    // Jeton expiré : nouveau jeton tout de suite, reprise au dernier message reçu
    if (info.code >= 40140 && info.code < 40150 && tries < 2) {
      tries++;
      open(true);
      return;
    }
    later();
  }

  // Coupure réseau : le navigateur retente seul tant que la connexion n'est pas fermée ; fermée
  // (réponse refusée, jeton périmé) : nouvelle tentative avec un nouveau jeton
  function broken(source) {
    state(false);
    if (source.readyState === EventSource.CLOSED) {
      drop();
      later();
    }
  }

  async function open(resume) {
    if (closed) return;
    clearTimeout(retryTimer);
    let grant;
    try {
      grant = await api.get(path);
    } catch (err) {
      if (closed) return;
      if ([401, 403, 404, 410].includes(err.status)) {
        drop();
        state(false);
        onRefused?.(err);
        return;
      }
      later();
      return;
    }
    if (closed || sleeping || !grant?.url) return;
    drop();
    const source = new EventSource(grant.url + (resume && lastId ? `&lastEvent=${encodeURIComponent(lastId)}` : ''));
    es = source;
    source.onopen = () => {
      if (es !== source) return;
      tries = 0;
      lastAt = Date.now();
      state(true);
    };
    source.onmessage = (e) => es === source && receive(e);
    source.addEventListener('heartbeat', () => {
      if (es !== source) return;
      const now = Date.now();
      if (lastBeat) beatGap = Math.min(5 * 60e3, Math.max(beatGap, now - lastBeat));
      lastBeat = now;
      lastAt = now;
    });
    // Même nom pour les deux : erreur envoyée par Ably (avec des données) ou coupure réseau (sans)
    source.addEventListener('error', (e) => {
      if (es !== source) return;
      if (e.data) refused(e);
      else broken(source);
    });
    // Jeton renouvelé 2 minutes avant la fin, avec reprise au dernier message reçu
    renewTimer = setTimeout(() => open(true), Math.max(30e3, (grant.expires || Date.now() + 3600e3) - Date.now() - 120e3));
  }

  // Connexion muette depuis trop longtemps (téléphone en veille, réseau changé) : refaite. Repérable
  // seulement si Ably envoie bien ses battements de cœur.
  const silent = () => es && lastBeat && Date.now() - lastAt > Math.max(45e3, beatGap * 2.5);
  const watch = setInterval(() => !document.hidden && silent() && open(true), 20e3);

  function onVisibility() {
    if (document.hidden) {
      clearTimeout(hiddenTimer);
      hiddenTimer = setTimeout(() => {
        sleeping = true;
        clearTimeout(retryTimer);
        drop();
        state(false);
      }, HIDDEN_CLOSE);
      return;
    }
    clearTimeout(hiddenTimer);
    if (sleeping) {
      // Plus de 2 minutes d'absence : la reprise n'est plus possible, nouvelle connexion
      sleeping = false;
      tries = 0;
      lastBeat = 0;
      open(false);
    } else if (silent()) open(true);
  }
  document.addEventListener('visibilitychange', onVisibility);

  open(false);

  return {
    get up() {
      return up;
    },
    // Le serveur signale qu'Ably refuse ses envois : connexion fermée, nouvel essai plus tard
    pause(ms) {
      if (closed) return;
      drop();
      state(false);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => open(false), ms);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      clearTimeout(hiddenTimer);
      clearInterval(watch);
      document.removeEventListener('visibilitychange', onVisibility);
      drop();
      state(false);
    },
  };
}

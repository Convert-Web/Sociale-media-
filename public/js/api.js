// Client HTTP minimal pour l'API d’AURUM, avec les réponses gardées d'avance (js/prefetch.js).
export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function send(method, url, body) {
  const opts = { method, headers: { 'x-vibz': '1' }, credentials: 'same-origin' };
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch {
    throw new ApiError(0, 'Connexion impossible. Vérifie ta connexion Internet.');
  }
  return handle(res);
}

// Écriture (j'aime, abonnement, message…) : les réponses gardées qu'elle rend périmées sont
// oubliées au départ ET à l'arrivée (une lecture partie pendant l'écriture a pu lire l'état d'avant)
async function request(method, url, body) {
  if (method === 'GET') return send(method, url, body);
  wrote(method, url);
  try {
    return await send(method, url, body);
  } finally {
    wrote(method, url);
  }
}

// Réponse déjà demandée ailleurs (session lancée par boot.js dès l'ouverture)
export async function fromResponse(promise) {
  let res;
  try {
    res = await promise;
  } catch {
    throw new ApiError(0, 'Connexion impossible. Vérifie ta connexion Internet.');
  }
  return handle(res);
}

// Version annoncée par le serveur à chaque réponse : quand elle change, l'application le signale
// (js/update.js télécharge alors la nouvelle version et la met en place d'elle-même)
let serverVersion = null;
function watchVersion(res) {
  const v = res.headers.get('x-vibz-version');
  if (!v || v === serverVersion) return;
  const first = serverVersion === null;
  serverVersion = v;
  if (!first) window.dispatchEvent(new CustomEvent('vibz:version', { detail: v }));
}

async function handle(res) {
  watchVersion(res);
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    const err = new ApiError(res.status, data?.error || 'Une erreur est survenue.', data?.code);
    if (res.status === 401) window.dispatchEvent(new CustomEvent('vibz:auth', { detail: err }));
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Réponses gardées d'avance. js/prefetch.js télécharge en coulisse les premières pages des
// écrans principaux ; un écran qui en demande une l'a aussitôt (une copie : l'écran peut la
// modifier sans toucher à l'original). Seules les adresses que prefetch.js déclare sont gardées,
// et chacune pour une durée limitée ; une réponse plus vieille repart au serveur.
// ---------------------------------------------------------------------------
const kept = new Map(); // clé → { at, ttl, text, pending }
let keepFor = () => 0; // durée de garde (ms) d'une adresse demandée par un écran ; 0 : jamais gardée
let wrote = () => {}; // prévenu de chaque écriture (début et fin)

// Clé d'une adresse : « /api/discover? » et « /api/discover » sont la même demande
export const keyOf = (url) => url.replace(/\?$/, '');

export function configureKeep({ ttl, onWrite }) {
  keepFor = ttl;
  wrote = onWrite;
}

const parse = (text) => JSON.parse(text);

function fresh(key) {
  const k = kept.get(key);
  return k?.text && Date.now() - k.at <= k.ttl ? k : null;
}

// Téléchargement gardé sous « key » (une demande déjà en route est attendue) ; rend le texte de la
// réponse
function load(key, url, ttl) {
  const entry = kept.get(key) || { at: 0, ttl, text: null, pending: null };
  if (entry.pending) return entry.pending;
  const started = Date.now();
  const done = () => {
    if (entry.pending === pending) entry.pending = null;
  };
  const pending = send('GET', url).then(
    (data) => {
      const text = JSON.stringify(data);
      // Oubliée entre-temps (écriture, autre compte) : la réponse sert à qui l'attendait, sans être
      // gardée ; partie avant celle déjà gardée : elle ne la remplace pas
      if (kept.get(key) === entry) {
        done();
        if (ttl > 0 && started >= entry.at) Object.assign(entry, { at: started, ttl, text });
        else if (!entry.text && !entry.pending) kept.delete(key);
      }
      return text;
    },
    (err) => {
      if (kept.get(key) === entry) {
        done();
        if (!entry.text && !entry.pending) kept.delete(key);
      }
      throw err;
    },
  );
  entry.pending = pending;
  kept.set(key, entry);
  return pending;
}

// Une adresse n'est servie de mémoire qu'une fois par écran, à son ouverture : ce que l'écran
// redemande ensuite (relecture régulière, mise à jour après une action) repart au serveur
const served = new Set();
export function newScreen() {
  served.clear();
}
// Nouveau toucher sur l'onglet de l'écran affiché : ce qu'il a lu de mémoire est oublié, il se
// rouvre avec ce que dit le serveur
export function forgetServed() {
  for (const key of served) kept.delete(key);
  served.clear();
}

// Lecture : la réponse gardée si elle est encore bonne, sinon le serveur (la réponse est alors
// gardée pour la fois suivante, si l'adresse fait partie de celles que l'on garde)
function get(url) {
  const key = keyOf(url);
  const ttl = keepFor(key);
  if (!ttl) return send('GET', url);
  const k = !served.has(key) && fresh(key);
  served.add(key);
  if (k) return Promise.resolve(parse(k.text));
  return load(key, url, ttl).then(parse);
}

// Téléchargement d'avance (des textes de quelques Ko : ils passent sans gêner la vidéo à l'écran).
// « again » : âge (ms) au-delà duquel la réponse gardée est relue ; elle reste servie pendant la
// relecture.
export function preload(url, { key = keyOf(url), ttl = keepFor(keyOf(url)), again = 0 } = {}) {
  const k = fresh(key);
  if (k && Date.now() - k.at < again) return Promise.resolve(parse(k.text));
  return load(key, url, ttl).then(parse);
}

// Réponse gardée seule, sans aller au serveur (null si absente ou trop vieille)
export function keptData(key) {
  const k = fresh(key);
  return k ? parse(k.text) : null;
}

// Âge de la réponse gardée (Infinity si absente)
export function keptAge(key) {
  const k = kept.get(key);
  return k?.text ? Date.now() - k.at : Infinity;
}

// Oubli des réponses gardées : toutes, ou celles que test(clé, texte) désigne
export function forget(test = null) {
  for (const [key, entry] of [...kept]) if (!test || test(key, entry.text || '')) kept.delete(key);
}

export const api = {
  get,
  post: (url, body = {}) => request('POST', url, body),
  patch: (url, body = {}) => request('PATCH', url, body),
  put: (url, body = {}) => request('PUT', url, body),
  del: (url, body) => request('DELETE', url, body),
};

export const enc = encodeURIComponent;

'use strict';
// Temps réel avec Ably (offre gratuite, sans carte bancaire) quand l'hébergeur ne garde aucune
// connexion ouverte (Vercel). Le serveur publie les évènements par HTTPS, regroupés en une seule
// requête par réponse ; le téléphone les reçoit par une connexion ouverte directement chez Ably,
// avec un jeton signé ici (aucun appel réseau pour le créer) qui ne permet que d'écouter ses propres
// canaux. Sans clé, ou si Ably refuse les envois : relecture régulière, comme avant.
const crypto = require('node:crypto');

const HOST = 'https://main.realtime.ably.net';
const TOKEN_TTL = 60 * 60; // secondes : le téléphone renouvelle son jeton avant la fin
const MAX_DATA = 60 * 1024; // un message Ably pèse au plus 64 Kio
const MAX_BODY = 1.5 * 1024 * 1024; // une requête groupée : moins de 2 Mio
const ONLINE = 90e3; // présence : vu il y a moins de 90 s (relecture régulière toutes les 45 s)
const PAUSE = 5 * 60e3; // envois refusés : relecture régulière pendant 5 minutes, puis nouvel essai

// Canaux : un par compte (notifications, messages, compteurs) ; pour un LIVE, le fil du direct,
// le canal du créateur (offres de connexion) et un canal par spectateur (réponse du créateur)
const channels = {
  user: (id) => `u:${id}`,
  live: (id) => `live:${id}`,
  host: (id) => `live:${id}:h`,
  peer: (id, peer) => `live:${id}:p:${peer}`,
};

// Clé d'API Ably : « appId.keyId:secret »
function parseKey(raw) {
  const m = /^([\w-]+\.[\w-]+):(\S+)$/.exec(String(raw || '').trim());
  return m ? { name: m[1], secret: m[2], basic: Buffer.from(`${m[1]}:${m[2]}`).toString('base64') } : null;
}

const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// Jeton JWT accepté par Ably : écoute seule (subscribe) des canaux donnés, pour une durée limitée.
// Émis 10 s « dans le passé » : une horloge légèrement en avance ne le rend pas invalide.
function signToken(key, list, ttl = TOKEN_TTL, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 10;
  const capability = Object.fromEntries(list.map((c) => [c, ['subscribe']]));
  const unsigned = `${part({ typ: 'JWT', alg: 'HS256', kid: key.name })}.${part({ iat, exp: iat + ttl + 10, 'x-ably-capability': JSON.stringify(capability) })}`;
  return `${unsigned}.${crypto.createHmac('sha256', key.secret).update(unsigned).digest('base64url')}`;
}

// Ably n'est utilisé que sans connexion permanente (REALTIME=poll, automatique sur Vercel) et avec
// une clé valable ; un serveur classique garde ses propres connexions (gratuites et illimitées)
function createAbly(config, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const raw = config.ably?.key;
  if (!raw) return null;
  const key = parseKey(raw);
  if (!key) {
    console.warn('ABLY_API_KEY ignorée : format attendu « appId.keyId:secret » (clé copiée depuis Ably, onglet API Keys).');
    return null;
  }
  if (config.realtime !== 'poll') return null;

  let queue = [];
  const inflight = new Set();
  let timer = null;
  let failures = 0;
  let downUntil = 0;
  let lastError = null;
  let lastOk = 0;
  let lastLog = 0;
  let sent = 0; // messages publiés depuis le démarrage de cette instance

  const ready = () => Date.now() >= downUntil;

  function failed(status, message) {
    failures++;
    lastError = { at: Date.now(), status, message: String(message).slice(0, 200) };
    if (Date.now() - lastLog > 60e3) {
      lastLog = Date.now();
      console.warn(`Ably : envoi refusé (${status || 'réseau'}) : ${lastError.message}`);
    }
    // Clé refusée, quota atteint ou Ably injoignable plusieurs fois de suite : pause
    if (failures >= 3 || status === 401 || status === 403) downUntil = Date.now() + PAUSE;
  }

  async function post(specs) {
    try {
      const res = await fetchImpl(`${HOST}/messages`, {
        method: 'POST',
        headers: { authorization: `Basic ${key.basic}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(specs),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        failures = 0;
        lastOk = Date.now();
        sent += specs.reduce((n, s) => n + s.channels.length * s.messages.length, 0);
        return;
      }
      const body = await res.json().catch(() => null);
      failed(res.status, body?.error?.message || body?.message || `HTTP ${res.status}`);
    } catch (err) {
      failed(0, err?.name === 'TimeoutError' ? 'délai dépassé' : err?.message || 'réseau');
    }
  }

  // Un même évènement envoyé à plusieurs comptes (groupe, LIVE) ne part qu'une fois, avec la liste
  // des canaux (100 au plus par envoi) ; les requêtes restent sous la taille permise
  async function send(batch) {
    const groups = new Map();
    for (const { channel, name, data } of batch) {
      const json = JSON.stringify(data ?? null);
      if (json.length > MAX_DATA) {
        console.warn(`Ably : évènement « ${name} » trop lourd (${json.length} octets) : laissé à la relecture régulière.`);
        continue;
      }
      const k = `${name}\u0000${json}`;
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { message: { name, data: json, encoding: 'json' }, channels: new Set() }));
      g.channels.add(channel);
    }
    const specs = [];
    for (const g of groups.values()) {
      const list = [...g.channels];
      for (let i = 0; i < list.length; i += 100) specs.push({ channels: list.slice(i, i + 100), messages: [g.message] });
    }
    let chunk = [];
    let size = 2;
    for (const spec of specs) {
      const s = JSON.stringify(spec).length + 1;
      if (chunk.length && size + s > MAX_BODY) {
        await post(chunk);
        chunk = [];
        size = 2;
      }
      chunk.push(spec);
      size += s;
    }
    if (chunk.length) await post(chunk);
  }

  // Envoi de tout ce qui attend ; la promesse se résout quand plus rien n'est en route
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (queue.length) {
      const batch = queue;
      queue = [];
      const p = send(batch).finally(() => inflight.delete(p));
      inflight.add(p);
    }
    return inflight.size ? Promise.all(inflight).then(() => {}) : Promise.resolve();
  }

  function publish(channel, name, data) {
    if (!ready()) return;
    queue.push({ channel, name, data });
    // Envoyé à la fin de la réponse en cours (voir middleware) ou, hors requête, après 250 ms
    if (!timer) {
      timer = setTimeout(flush, 250);
      timer.unref?.();
    }
  }

  // Jeton et adresse de la connexion SSE (battements de cœur explicites : connexion muette repérable)
  function grant(list) {
    const now = Date.now();
    const token = signToken(key, list, TOKEN_TTL, now);
    return { url: `${HOST}/sse?v=1.2&channels=${list.map(encodeURIComponent).join(',')}&heartbeats=true&accessToken=${token}`, expires: now + TOKEN_TTL * 1000 };
  }

  return {
    channels,
    ready,
    publish,
    flush,
    grant,
    pending: () => queue.length > 0 || inflight.size > 0,
    status: () => ({ ready: ready(), failures, lastError, lastOk: lastOk || null, sent, app: key.name.split('.')[0] }),
  };
}

// Hub temps réel enrichi : les connexions SSE du serveur (s'il y en a) et Ably pour les comptes
// présents (vus il y a moins de 90 s dans la table presence, relue au plus toutes les 10 s)
class AblyHub {
  constructor(inner, ably) {
    this.inner = inner;
    this.ably = ably;
    this.remote = true;
    this.online = new Set();
    this.marked = new Map(); // comptes vus par cette instance depuis la dernière relecture
    this.loadedAt = 0;
    this.loading = null;
  }

  attach(userId, req, res) {
    this.inner.attach(userId, req, res);
  }

  isOnline(userId) {
    return this.inner.isOnline(userId) || this.online.has(userId);
  }

  onlineIds() {
    return [...new Set([...this.inner.onlineIds(), ...this.online])];
  }

  send(userId, event, data) {
    this.inner.send(userId, event, data);
    if (this.online.has(userId)) this.ably.publish(channels.user(userId), event, data);
  }

  broadcastRaw(payload) {
    this.inner.broadcastRaw(payload);
  }

  close() {
    this.inner.close();
  }

  // Le compte vient de se manifester (relecture, conversation ouverte, jeton demandé)
  seen(userId) {
    if (!userId) return;
    this.online.add(userId);
    this.marked.set(userId, Date.now());
  }

  refresh(db) {
    if (this.loading) return this.loading;
    if (Date.now() - this.loadedAt < 10e3) return null;
    const started = Date.now();
    this.loading = db
      .all('SELECT user_id FROM presence WHERE seen_at > ?', started - ONLINE)
      .then((rows) => {
        const online = new Set(rows.map((r) => r.user_id));
        for (const [id, at] of this.marked) {
          if (at > Date.now() - ONLINE) online.add(id);
          else this.marked.delete(id);
        }
        this.online = online;
        this.loadedAt = Date.now();
      })
      .catch((err) => console.warn('Présence illisible :', err.message))
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }
}

// Sur chaque requête de l'API : présence relue si besoin, et évènements publiés avant la fin de
// la réponse (sur Vercel, rien ne s'exécute plus une fois la réponse partie)
function ablyMiddleware(ctx) {
  const { ably, hub } = ctx;
  return async (req, res, next) => {
    const end = res.end;
    res.end = function endAfterPublish(...args) {
      if (!ably.pending()) return end.apply(this, args);
      ably.flush().then(() => {
        try {
          end.apply(this, args);
        } catch (err) {
          console.error(err);
        }
      });
      return this;
    };
    try {
      const loading = hub.refresh?.(ctx.db);
      // Première requête de cette instance : la liste des présents est chargée avant de répondre
      if (loading && !hub.loadedAt) await loading;
    } catch {
      /* présence indisponible : évènements laissés à la relecture régulière */
    }
    next();
  };
}

module.exports = { createAbly, AblyHub, ablyMiddleware, parseKey, signToken, channels, ABLY_HOST: HOST };

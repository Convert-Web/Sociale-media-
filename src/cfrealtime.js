'use strict';
// LIVE avec Cloudflare Realtime (offre gratuite : 1 000 Go par mois, relais et diffusion ensemble).
// - Relais TURN : identifiants de quelques heures créés ici (la clé ne quitte jamais le serveur).
//   Le LIVE se connecte alors aussi sur les réseaux qui bloquent les liaisons directes.
// - Diffusion SFU : le téléphone du créateur envoie son image une seule fois à Cloudflare, qui la
//   redistribue à chaque spectateur. Tous les appels à l'API (avec le secret de l'application)
//   passent par ce serveur ; les téléphones ne reçoivent que des descriptions WebRTC.
// La consommation est estimée ici (temps regardé par Cloudflare × débit plafonné du créateur) :
// au-delà du plafond, les nouveaux spectateurs reçoivent l'image du créateur, comme sans Cloudflare.

const BASE = 'https://rtc.live.cloudflare.com/v1';
const PAUSE = 5 * 60 * 1000;
const TURN_TTL = 6 * 3600; // secondes de validité des identifiants donnés aux téléphones
const TURN_REUSE = 20 * 60 * 1000; // mêmes identifiants pour tous pendant 20 min au plus
// Débit de l'image envoyée par le créateur (plafonné par son téléphone), son compris : sert à
// estimer les octets que Cloudflare envoie à chaque spectateur
const VIDEO_BITRATE = 1500000;
const BYTES_PER_SEC = Math.round((VIDEO_BITRATE + 100000) / 8);

class RealtimeError extends Error {
  constructor(status, code, message) {
    super(`${code || `HTTP ${status}`}${message ? ` : ${message}` : ''}`);
    this.status = status;
    this.code = code || '';
  }
}

// Serveurs ICE renvoyés par Cloudflare : seules les adresses stun:/turn:/turns: sont gardées (et
// pas le port 53, que les navigateurs refusent)
function cleanServers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list) {
    const urls = (Array.isArray(s?.urls) ? s.urls : [s?.urls]).filter((u) => typeof u === 'string' && /^(stun|turns?):[^\s]+$/.test(u) && !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    const entry = { urls };
    if (typeof s.username === 'string' && typeof s.credential === 'string') Object.assign(entry, { username: s.username, credential: s.credential });
    out.push(entry);
  }
  return out;
}

function createRealtime(config, { fetch: doFetch = globalThis.fetch } = {}) {
  const c = config.cfRealtime || {};
  if (Boolean(c.turnKeyId) !== Boolean(c.turnToken)) console.warn('Cloudflare Realtime : relais incomplet (CF_TURN_KEY_ID et CF_TURN_KEY_API_TOKEN) : relais coupé.');
  if (Boolean(c.appId) !== Boolean(c.appSecret)) console.warn('Cloudflare Realtime : diffusion incomplète (CF_SFU_APP_ID et CF_SFU_APP_SECRET) : diffusion coupée.');
  const turn = Boolean(c.turnKeyId && c.turnToken);
  const sfu = Boolean(c.appId && c.appSecret);
  if (!turn && !sfu) return null;
  const base = (c.base || BASE).replace(/\/$/, '');

  // État de chaque service pour l'administration ; pause de 5 min après 3 échecs de suite ou un refus
  // de la clé (le LIVE continue sans : image directe du créateur)
  const health = () => ({ failures: 0, pausedUntil: 0, lastError: null, lastErrorAt: 0, lastOk: 0, calls: 0 });
  const state = { turn: health(), sfu: health() };
  const ok = (h) => {
    h.failures = 0;
    h.lastOk = Date.now();
  };
  const note = (h, err) => {
    h.lastError = String(err?.message || err).slice(0, 300);
    h.lastErrorAt = Date.now();
  };
  const failed = (h, err, name) => {
    h.failures++;
    note(h, err);
    if (h.failures >= 3 || err?.status === 401 || err?.status === 403) {
      if (h.pausedUntil < Date.now()) console.warn(`Cloudflare Realtime (${name}) indisponible (${h.lastError}) : LIVE sans ce service pendant 5 min.`);
      h.pausedUntil = Date.now() + PAUSE;
    }
  };

  async function call(h, name, method, path, { token, body, timeout = 8000 } = {}) {
    h.calls++;
    let res;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      const e = new RealtimeError(0, 'network', err?.message || 'réseau');
      failed(h, e, name);
      throw e;
    }
    const text = await res.text().catch(() => '');
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* réponse illisible */
    }
    if (!res.ok || !data || data.errorCode) {
      const e = new RealtimeError(res.status, data?.errorCode || '', data?.errorDescription || text.slice(0, 120));
      // Refus d'une demande précise (piste absente, description invalide) : noté, mais pas une panne
      if (!data || res.status >= 500 || res.status === 401 || res.status === 403 || res.status === 429) failed(h, e, name);
      else note(h, e);
      throw e;
    }
    ok(h);
    return data;
  }
  // Erreur propre à une piste (réponse 200 avec une piste refusée)
  const trackError = (data) => {
    const bad = (data?.tracks || []).find((t) => t?.errorCode);
    if (!bad) return;
    const e = new RealtimeError(200, bad.errorCode, bad.errorDescription || '');
    note(state.sfu, e);
    throw e;
  };

  // Relais TURN : identifiants partagés quelques minutes (une création toutes les 20 min au plus)
  let turnCache = null;
  let turnPending = null;
  async function iceServers() {
    if (!turn || Date.now() < state.turn.pausedUntil) return null;
    if (turnCache && Date.now() - turnCache.at < TURN_REUSE) return turnCache.servers;
    turnPending =
      turnPending ||
      call(state.turn, 'relais', 'POST', `/turn/keys/${encodeURIComponent(c.turnKeyId)}/credentials/generate-ice-servers`, { token: c.turnToken, body: { ttl: TURN_TTL } })
        .then((data) => {
          const servers = cleanServers(data.iceServers);
          if (!servers.some((s) => s.username)) throw new RealtimeError(200, 'no_turn', 'aucun serveur relais dans la réponse');
          turnCache = { at: Date.now(), servers };
          return servers;
        })
        .finally(() => (turnPending = null));
    try {
      return await turnPending;
    } catch {
      // Création refusée : les derniers identifiants resservent tant qu'il leur reste la moitié de leur durée
      return turnCache && Date.now() - turnCache.at < (TURN_TTL * 1000) / 2 ? turnCache.servers : null;
    }
  }

  // Diffusion SFU
  const app = (p) => `/apps/${encodeURIComponent(c.appId)}${p}`;
  const sfuCall = (method, path, body) => call(state.sfu, 'diffusion', method, app(path), { token: c.appSecret, body });
  async function newSession() {
    const data = await sfuCall('POST', '/sessions/new');
    if (typeof data.sessionId !== 'string' || !data.sessionId) throw new RealtimeError(200, 'no_session', 'session absente de la réponse');
    return data.sessionId;
  }
  // Le créateur publie ses pistes (offre de son téléphone) : réponse de Cloudflare à lui transmettre
  async function publish(sdp, tracks) {
    const sessionId = await newSession();
    const data = await sfuCall('POST', `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
      sessionDescription: { type: 'offer', sdp },
      tracks: tracks.map((t) => ({ location: 'local', mid: t.mid, trackName: t.trackName })),
    });
    trackError(data);
    if (data.sessionDescription?.type !== 'answer' || !data.sessionDescription.sdp) throw new RealtimeError(200, 'no_answer', 'réponse WebRTC absente');
    return { sessionId, sdp: data.sessionDescription.sdp };
  }
  // Un spectateur reçoit les pistes du créateur : offre de Cloudflare, à laquelle son téléphone répond
  async function pull(fromSession, trackNames) {
    const sessionId = await newSession();
    const data = await sfuCall('POST', `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
      tracks: trackNames.map((trackName) => ({ location: 'remote', sessionId: fromSession, trackName })),
    });
    trackError(data);
    if (data.sessionDescription?.type !== 'offer' || !data.sessionDescription.sdp) throw new RealtimeError(200, 'no_offer', 'offre WebRTC absente');
    return { sessionId, sdp: data.sessionDescription.sdp };
  }
  async function renegotiate(sessionId, sdp) {
    await sfuCall('PUT', `/sessions/${encodeURIComponent(sessionId)}/renegotiate`, { sessionDescription: { type: 'answer', sdp } });
  }

  const view = (h, on) => ({ on, ready: on && Date.now() >= h.pausedUntil, failures: h.failures, pausedUntil: h.pausedUntil > Date.now() ? h.pausedUntil : null, lastError: h.lastError, lastErrorAt: h.lastErrorAt || null, lastOk: h.lastOk || null, calls: h.calls });
  return {
    turn,
    sfu,
    maxBytes: c.maxBytes,
    sfuReady: () => sfu && Date.now() >= state.sfu.pausedUntil,
    iceServers,
    publish,
    pull,
    renegotiate,
    status: () => ({ turn: view(state.turn, turn), sfu: view(state.sfu, sfu) }),
  };
}

// Consommation du mois (estimée) : temps regardé par Cloudflare (diffusion ou relais), compté
// par LIVE à chaque signe de vie du créateur
const monthStart = (now = Date.now()) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
async function liveUsage(ctx) {
  const { ms } = await ctx.db.get('SELECT COALESCE(SUM(billed_ms), 0) AS ms FROM lives WHERE started_at >= ?', monthStart());
  return { usedBytes: Math.round((ms / 1000) * BYTES_PER_SEC), hours: ms / 3600e3 };
}
// Cloudflare utilisable pour un nouveau LIVE ou un nouveau spectateur (plafond pas atteint)
async function realtimeRoom(ctx) {
  if (!ctx.cfRealtime) return false;
  return (await liveUsage(ctx)).usedBytes < ctx.cfRealtime.maxBytes;
}

module.exports = { createRealtime, liveUsage, realtimeRoom, cleanServers, RealtimeError, VIDEO_BITRATE, BYTES_PER_SEC };

'use strict';
// Faux Cloudflare Realtime pour les tests : API d'une application de diffusion (SFU) et création
// d'identifiants de relais (TURN), avec les formes de réponse du vrai service. Les descriptions
// WebRTC échangées sont factices ; les clés sont vérifiées comme sur le vrai service.
function fakeRealtime({ appId = 'app123', appSecret = 'sfu-secret', turnKeyId = 'turn123', turnToken = 'turn-token' } = {}) {
  const sessions = new Map(); // id → { tracks: Map(nom → { mid, location, from }), answers: [] }
  const log = []; // { method, path, body }
  const state = { down: false, turnDown: false };
  let n = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  async function fetch(url, init = {}) {
    const u = new URL(url);
    const method = init.method || 'GET';
    const auth = init.headers?.authorization || '';
    const body = init.body ? JSON.parse(init.body) : null;
    log.push({ method, path: u.pathname, body });
    let m = /^\/v1\/turn\/keys\/([^/]+)\/credentials\/generate-ice-servers$/.exec(u.pathname);
    if (m) {
      if (state.turnDown) return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      if (method !== 'POST' || m[1] !== turnKeyId || auth !== `Bearer ${turnToken}`) return json(401, { errorCode: 'unauthorized', errorDescription: 'invalid token' });
      if (!(body?.ttl > 0)) return json(400, { errorCode: 'invalid_params', errorDescription: 'ttl' });
      n++;
      return json(201, {
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp', 'turn:turn.cloudflare.com:53?transport=udp'], username: `user${n}`, credential: `cred${n}` },
        ],
      });
    }
    m = /^\/v1\/apps\/([^/]+)\/sessions\/([^/]+)(\/tracks\/new|\/renegotiate)?$/.exec(u.pathname);
    if (!m) return json(404, { errorCode: 'not_found' });
    if (state.down) return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    if (m[1] !== appId || auth !== `Bearer ${appSecret}`) return json(401, { errorCode: 'unauthorized', errorDescription: 'invalid app secret' });
    if (m[2] === 'new' && !m[3]) {
      if (method !== 'POST') return json(405, { errorCode: 'invalid_params' });
      const id = `sess${++n}`;
      sessions.set(id, { tracks: new Map(), answers: [] });
      return json(201, { sessionId: id });
    }
    const sess = sessions.get(m[2]);
    if (!sess) return json(404, { errorCode: 'not_found', errorDescription: 'session not found' });
    if (m[3] === '/tracks/new' && method === 'POST') {
      const tracks = body?.tracks || [];
      if (tracks.length && tracks.every((t) => t.location === 'local')) {
        const offer = body.sessionDescription;
        if (offer?.type !== 'offer' || !String(offer.sdp).startsWith('v=0')) return json(400, { errorCode: 'invalid_session_description', errorDescription: 'offer expected' });
        for (const t of tracks) sess.tracks.set(t.trackName, { mid: t.mid, location: 'local' });
        return json(200, { requiresImmediateRenegotiation: false, tracks: tracks.map((t) => ({ trackName: t.trackName, mid: t.mid })), sessionDescription: { type: 'answer', sdp: `v=0\r\na=fake-answer:${m[2]}\r\n` } });
      }
      const out = tracks.map((t, i) => {
        const from = sessions.get(t.sessionId);
        if (t.location !== 'remote' || !from?.tracks.has(t.trackName)) return { trackName: t.trackName, sessionId: t.sessionId, errorCode: 'not_found_track_error', errorDescription: 'track not found' };
        sess.tracks.set(t.trackName, { mid: String(i), location: 'remote', from: t.sessionId });
        return { trackName: t.trackName, sessionId: t.sessionId, mid: String(i) };
      });
      return json(200, { requiresImmediateRenegotiation: true, tracks: out, sessionDescription: { type: 'offer', sdp: `v=0\r\na=fake-offer:${m[2]}\r\n` } });
    }
    if (m[3] === '/renegotiate' && method === 'PUT') {
      if (body?.sessionDescription?.type !== 'answer') return json(400, { errorCode: 'invalid_session_description', errorDescription: 'answer expected' });
      sess.answers.push(body.sessionDescription.sdp);
      return json(200, {});
    }
    return json(404, { errorCode: 'not_found' });
  }

  return { fetch, sessions, log, state, config: { appId, appSecret, turnKeyId, turnToken, maxBytes: 900e9 } };
}

module.exports = { fakeRealtime };

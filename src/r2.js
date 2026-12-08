'use strict';
// Cloudflare R2 : stockage des vidéos, compatible S3, gratuit jusqu'à 10 Go et sans frais de sortie.
// Sans les quatre réglages (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET), rien
// ne change : les vidéos restent dans la base, comme avant.
// - Envoi : le téléphone envoie la vidéo directement à R2, en parties de 8 Mo, par des adresses
//   signées ici (aucun octet ne passe par Vercel) ; le serveur ouvre, vérifie et termine l'envoi.
// - Lecture : directement depuis R2, par des adresses signées à durée limitée (le compartiment
//   reste privé) ; celles des vidéos de messages sont propres à la demande et courtes.
// Signature AWS « Signature Version 4 », écrite ici (pas de dépendance), vérifiée sur les exemples
// de la documentation AWS (test/r2.test.js).
const crypto = require('node:crypto');

const PART = 8 * 1024 * 1024; // taille des parties (R2 : toutes égales sauf la dernière, 5 Mo minimum)

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// Encodage S3 (RFC 3986) : tout sauf A-Z a-z 0-9 - _ . ~
const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (p) => p.split('/').map(enc).join('/');
const amzDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const canonicalQuery = (query) =>
  Object.entries(query)
    .map(([k, v]) => [enc(k), enc(v ?? '')])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

// Signataire : clés d'accès, région (« auto » pour R2), service s3
function signer({ accessKeyId, secretAccessKey, region = 'auto', service = 's3' }) {
  const keys = new Map(); // jour → clé de signature
  const keyFor = (day) => {
    let k = keys.get(day);
    if (!k) {
      k = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
      keys.clear();
      keys.set(day, k);
    }
    return k;
  };
  const scope = (date) => `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
  const signature = (date, canonical) =>
    crypto.createHmac('sha256', keyFor(date.slice(0, 8))).update(['AWS4-HMAC-SHA256', date, scope(date), sha256(canonical)].join('\n')).digest('hex');

  return {
    // Adresse signée (méthode, hôte, chemin, paramètres), valable `expires` secondes à partir de `now`
    presign({ method, host, path, query = {}, expires, now = Date.now() }) {
      const date = amzDate(now);
      const q = {
        ...query,
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${accessKeyId}/${scope(date)}`,
        'X-Amz-Date': date,
        'X-Amz-Expires': String(expires),
        'X-Amz-SignedHeaders': 'host',
      };
      const qs = canonicalQuery(q);
      const canonical = [method, encPath(path), qs, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
      return `https://${host}${encPath(path)}?${qs}&X-Amz-Signature=${signature(date, canonical)}`;
    },
    // En-têtes signés d'une requête du serveur (toutes les en-têtes données sont signées)
    sign({ method, host, path, query = {}, headers = {}, payloadHash, now = Date.now() }) {
      const date = amzDate(now);
      const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': date };
      const names = Object.keys(all).sort();
      const canonical = [method, encPath(path), canonicalQuery(query), names.map((n) => `${n}:${all[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
      const out = { ...all };
      delete out.host; // donné par l'adresse
      out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope(date)}, SignedHeaders=${names.join(';')}, Signature=${signature(date, canonical)}`;
      return out;
    },
  };
}

// Petit lecteur XML (réponses S3 simples)
const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const tag = (xml, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? unxml(m[1]) : null;
};
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

class R2Error extends Error {
  constructor(status, code, message) {
    super(`R2 ${status}${code ? ` ${code}` : ''}${message ? ` : ${message}` : ''}`);
    this.status = status;
    this.code = code;
  }
}

// Client R2 ; null sans configuration complète
function createR2(config, { fetch: doFetch = globalThis.fetch } = {}) {
  const c = config.r2 || {};
  const set = ['accountId', 'accessKeyId', 'secretAccessKey', 'bucket'].filter((k) => c[k]);
  if (set.length < 4) {
    if (set.length) console.warn('R2 : réglages incomplets (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET) : les vidéos restent dans la base.');
    return null;
  }
  let endpoint;
  try {
    endpoint = new URL(c.endpoint || `https://${c.accountId}.r2.cloudflarestorage.com`);
    if (endpoint.protocol !== 'https:' && !c.allowHttp) throw new Error('https');
  } catch {
    console.warn('R2 : adresse R2_ENDPOINT invalide : les vidéos restent dans la base.');
    return null;
  }
  const host = endpoint.host;
  const sig = signer({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey });
  const objectPath = (key) => `/${c.bucket}/${key}`;
  const origin = `${endpoint.protocol}//${host}`;

  // État pour l'administration ; pause de 5 min après 3 échecs de suite ou un refus des clés
  const state = { failures: 0, pausedUntil: 0, lastError: null, lastErrorAt: 0, lastOk: 0 };
  const ok = () => {
    state.failures = 0;
    state.lastOk = Date.now();
  };
  const failed = (err) => {
    state.failures++;
    state.lastError = String(err?.message || err).slice(0, 300);
    state.lastErrorAt = Date.now();
    if (state.failures >= 3 || err?.status === 401 || err?.status === 403) {
      if (state.pausedUntil < Date.now()) console.warn(`R2 indisponible (${state.lastError}) : envois dans la base pendant 5 min.`);
      state.pausedUntil = Date.now() + 5 * 60 * 1000;
    }
  };

  // Requête signée du serveur vers R2
  async function call(method, key, { query = {}, headers = {}, body, timeout = 15000, expect = [200] } = {}) {
    const payload = body === undefined ? '' : body;
    const signed = sig.sign({ method, host, path: objectPath(key), query, headers, payloadHash: sha256(payload) });
    const qs = canonicalQuery(query);
    let res;
    try {
      res = await doFetch(`${origin}${encPath(objectPath(key))}${qs ? `?${qs}` : ''}`, {
        method,
        headers: signed,
        body: body === undefined ? undefined : body,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      const e = new R2Error(0, 'NETWORK', err?.message || 'réseau');
      failed(e);
      throw e;
    }
    if (!expect.includes(res.status)) {
      const text = await res.text().catch(() => '');
      const e = new R2Error(res.status, tag(text, 'Code'), tag(text, 'Message'));
      // Absence (vidéo déjà effacée, envoi déjà terminé) : une réponse normale, pas une panne
      if (res.status !== 404) failed(e);
      throw e;
    }
    ok();
    return res;
  }

  const r2 = {
    PART,
    bucket: c.bucket,
    host,
    maxBytes: c.maxBytes,
    maxOpsA: c.maxOpsA,
    // Envois directs possibles (configuration présente, pas en pause après des échecs)
    ready: () => state.pausedUntil <= Date.now(),
    status: () => ({ bucket: c.bucket, ready: r2.ready(), failures: state.failures, lastError: state.lastError, lastErrorAt: state.lastErrorAt || null, lastOk: state.lastOk || null }),

    // Adresse de lecture signée. Avec `window`, la signature est la même pour tous pendant cette
    // fenêtre (adresse gardée en cache par le navigateur), et reste valable au moins ttl − window.
    presignGet(key, { ttl, window = 0, now = Date.now() } = {}) {
      const at = window ? Math.floor(now / window) * window : now;
      return { url: sig.presign({ method: 'GET', host, path: objectPath(key), expires: ttl, now: at }), exp: at + ttl * 1000 };
    },
    // Adresses d'envoi des parties (1 à n) d'un envoi ouvert
    partUrls(key, uploadId, n, { ttl = 3 * 3600, now = Date.now() } = {}) {
      return Array.from({ length: n }, (_, i) =>
        sig.presign({ method: 'PUT', host, path: objectPath(key), query: { partNumber: String(i + 1), uploadId }, expires: ttl, now }),
      );
    },
    async createUpload(key, contentType) {
      const res = await call('POST', key, {
        query: { uploads: '' },
        headers: { 'content-type': contentType, 'cache-control': 'public, max-age=31536000, immutable' },
      });
      const id = tag(await res.text(), 'UploadId');
      if (!id) throw new R2Error(res.status, 'NoUploadId');
      return id;
    },
    // Parties reçues : [{ n, etag, size }]
    async listParts(key, uploadId) {
      const parts = [];
      let marker = '';
      for (let page = 0; page < 20; page++) {
        const query = { uploadId, 'max-parts': '1000' };
        if (marker) query['part-number-marker'] = marker;
        const xml = await (await call('GET', key, { query })).text();
        for (const p of tags(xml, 'Part')) parts.push({ n: Number(tag(p, 'PartNumber')), etag: tag(p, 'ETag'), size: Number(tag(p, 'Size')) });
        if (tag(xml, 'IsTruncated') !== 'true') break;
        marker = tag(xml, 'NextPartNumberMarker') || '';
        if (!marker) break;
      }
      return parts.sort((a, b) => a.n - b.n);
    },
    async completeUpload(key, uploadId, parts) {
      const body = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${escXml(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
      const res = await call('POST', key, { query: { uploadId }, headers: { 'content-type': 'application/xml' }, body, timeout: 60000 });
      const text = await res.text();
      if (/<Error>/.test(text)) {
        const e = new R2Error(500, tag(text, 'Code'), tag(text, 'Message'));
        failed(e);
        throw e;
      }
    },
    async abortUpload(key, uploadId) {
      await call('DELETE', key, { query: { uploadId }, expect: [200, 204] });
    },
    async deleteObject(key) {
      await call('DELETE', key, { expect: [200, 204] });
    },
    // Taille d'un objet (null : absent)
    async headObject(key) {
      try {
        const res = await call('HEAD', key);
        return Number(res.headers.get('content-length'));
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },
    // Octets [start, end] d'un objet
    async getRange(key, start, end) {
      const res = await call('GET', key, { headers: { range: `bytes=${start}-${end}` }, expect: [200, 206], timeout: 30000 });
      const buf = Buffer.from(await res.arrayBuffer());
      return res.status === 200 ? buf.subarray(start, end + 1) : buf;
    },
    // Partie envoyée par le serveur (déplacement des vidéos de la base vers R2)
    async putPart(key, uploadId, n, data) {
      await call('PUT', key, { query: { partNumber: String(n), uploadId }, body: data, timeout: 60000 });
    },
  };
  return r2;
}

module.exports = { createR2, signer, R2Error, PART };

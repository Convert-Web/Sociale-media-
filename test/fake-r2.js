'use strict';
// Faux Cloudflare R2 pour les tests (et l'essai navigateur) : objets et envois en plusieurs parties
// en mémoire ; chaque requête doit être signée comme sur le vrai R2 (adresse signée du téléphone,
// ou en-têtes signés du serveur).
const crypto = require('node:crypto');
const { signer } = require('../src/r2');

const MB = 1024 * 1024;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const fromAmzDate = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15));

function fakeR2({ bucket = 'aurum-videos', account = 'acc123' } = {}) {
  const accessKeyId = 'AKTEST1234';
  const secretAccessKey = 'secret/Test+Key';
  const host = `${account}.r2.cloudflarestorage.com`;
  const sig = signer({ accessKeyId, secretAccessKey });
  const objects = new Map();
  const uploads = new Map();
  const log = [];
  let next = 1;
  const xml = (status, body, headers = {}) => new Response(body, { status, headers: { 'content-type': 'application/xml', ...headers } });
  const err = (status, code) => xml(status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
  const etag = (buf) => `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
  const fake = {
    host,
    objects,
    uploads,
    log,
    down: false,
    config: { accountId: account, accessKeyId, secretAccessKey, bucket, maxBytes: 9.5e9, maxOpsA: 900000 },
    async fetch(url, opts = {}) {
      if (fake.down) throw new TypeError('fetch failed');
      const u = new URL(url);
      const method = (opts.method || 'GET').toUpperCase();
      const raw = opts.body;
      const body = raw === undefined || raw === null ? Buffer.alloc(0) : Buffer.isBuffer(raw) ? raw : typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(await new Response(raw).arrayBuffer());
      if (u.host !== host) return err(400, 'WrongHost');
      const path = decodeURIComponent(u.pathname);
      const [, b, ...rest] = path.split('/');
      if (b !== bucket) return err(404, 'NoSuchBucket');
      const key = rest.join('/');
      const q = Object.fromEntries(u.searchParams);
      const headers = new Headers(opts.headers || {});
      const phone = Boolean(q['X-Amz-Signature']);
      if (phone) {
        const { 'X-Amz-Signature': given, 'X-Amz-Algorithm': _a, 'X-Amz-Credential': cred, 'X-Amz-Date': date, 'X-Amz-Expires': expires, 'X-Amz-SignedHeaders': _s, ...params } = q;
        if (!cred.startsWith(`${accessKeyId}/`)) return err(403, 'InvalidAccessKeyId');
        const at = fromAmzDate(date);
        if (at + Number(expires) * 1000 < Date.now()) return err(403, 'ExpiredRequest');
        const expect = new URL(sig.presign({ method, host, path, query: params, expires: Number(expires), now: at })).searchParams.get('X-Amz-Signature');
        if (expect !== given) return err(403, 'SignatureDoesNotMatch');
      } else {
        const auth = headers.get('authorization') || '';
        const names = /SignedHeaders=([^,]+)/.exec(auth)?.[1].split(';') || [];
        const signed = Object.fromEntries(names.filter((n) => !['host', 'x-amz-content-sha256', 'x-amz-date'].includes(n)).map((n) => [n, headers.get(n)]));
        const payloadHash = headers.get('x-amz-content-sha256');
        if (payloadHash !== sha256(body)) return err(400, 'XAmzContentSHA256Mismatch');
        const expect = sig.sign({ method, host, path, query: q, headers: signed, payloadHash, now: fromAmzDate(headers.get('x-amz-date')) });
        if (expect.authorization !== auth) return err(403, 'SignatureDoesNotMatch');
      }
      log.push({ method, key, op: Object.keys(q).filter((k) => !k.startsWith('X-Amz')).join(','), phone });
      // Envois en plusieurs parties
      if (method === 'POST' && 'uploads' in q) {
        const id = `up${next++}`;
        uploads.set(id, { key, type: headers.get('content-type'), cache: headers.get('cache-control'), parts: new Map() });
        return xml(200, `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (q.uploadId) {
        const up = uploads.get(q.uploadId);
        if (!up || up.key !== key) return err(404, 'NoSuchUpload');
        if (method === 'PUT') {
          up.parts.set(Number(q.partNumber), body);
          return new Response(null, { status: 200, headers: { etag: etag(body) } });
        }
        if (method === 'GET') {
          const parts = [...up.parts].sort((a, c) => a[0] - c[0]);
          return xml(200, `<ListPartsResult><IsTruncated>false</IsTruncated>${parts.map(([n, d]) => `<Part><PartNumber>${n}</PartNumber><ETag>${etag(d).replace(/"/g, '&quot;')}</ETag><Size>${d.length}</Size></Part>`).join('')}</ListPartsResult>`);
        }
        if (method === 'DELETE') {
          uploads.delete(q.uploadId);
          return new Response(null, { status: 204 });
        }
        if (method === 'POST') {
          const asked = [...body.toString().matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)].map((m) => ({ n: Number(m[1]), etag: m[2] }));
          const datas = [];
          for (const [i, p] of asked.entries()) {
            const d = up.parts.get(p.n);
            if (!d || etag(d) !== p.etag || p.n !== i + 1) return err(400, 'InvalidPart');
            datas.push(d);
          }
          // R2 : toutes les parties de même taille (5 Mo au moins), sauf la dernière
          if (datas.slice(0, -1).some((d) => d.length !== datas[0].length || d.length < 5 * MB)) return err(400, 'InvalidPart');
          objects.set(key, { body: Buffer.concat(datas), type: up.type, cache: up.cache });
          uploads.delete(q.uploadId);
          return xml(200, `<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
        }
      }
      const obj = objects.get(key);
      if (method === 'DELETE') {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!obj) return method === 'HEAD' ? new Response(null, { status: 404 }) : err(404, 'NoSuchKey');
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(obj.body.length) } });
      if (method === 'GET') {
        const m = /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') || '');
        if (!m) return new Response(obj.body, { status: 200, headers: { 'content-type': obj.type } });
        const start = Number(m[1]);
        const end = Math.min(obj.body.length - 1, m[2] === '' ? Infinity : Number(m[2]));
        return new Response(obj.body.subarray(start, end + 1), { status: 206, headers: { 'content-type': obj.type, 'content-range': `bytes ${start}-${end}/${obj.body.length}` } });
      }
      return err(405, 'MethodNotAllowed');
    },
  };
  return fake;
}

module.exports = { fakeR2 };

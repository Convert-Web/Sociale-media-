'use strict';
// L'Actu : actualités (flux RSS des médias), podcasts (flux audio) et vidéos (chaînes YouTube).
// Rien de lourd n'est stocké : seulement le titre, le court résumé fourni par le média, l'image
// et l'adresse d'origine ; l'article se lit chez le média, l'audio et la vidéo se jouent depuis
// la plateforme qui les publie.
const dns = require('node:dns').promises;
const net = require('node:net');
const { privateIp } = require('./netguard');
const { XMLParser } = require('fast-xml-parser');

// En-tête simple (caractères ASCII seulement : contrainte des en-têtes HTTP)
const UA = 'Mozilla/5.0 (compatible; FeedReader/1.0)';
const KINDS = ['article', 'podcast', 'video'];

// ---------------------------------------------------------------------------
// Récupération sûre d'une page distante (pas d'adresse interne, taille et durée bornées)
// ---------------------------------------------------------------------------
// Adresses réservées (réseau interne, machine elle-même, métadonnées de l'hébergeur…) : netguard.js

async function assertPublicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Adresse invalide.');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Seules les adresses http(s) sont acceptées.');
  // Tests automatiques uniquement : un faux serveur de flux tourne sur la machine
  if (process.env.VIBZ_ALLOW_LOCAL_FETCH === '1' && process.env.NODE_ENV === 'test') return u;
  if (u.port && !['80', '443'].includes(u.port)) throw new Error('Adresse non autorisée.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Adresse non autorisée.');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('Adresse non autorisée.');
  return u;
}

async function safeFetch(raw, { maxBytes = 1.5 * 1024 * 1024, timeout = 6000, accept } = {}) {
  let url = raw;
  for (let hop = 0; hop < 4; hop++) {
    const u = await assertPublicUrl(url);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    let res;
    try {
      res = await fetch(u, {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'user-agent': UA, accept: accept || 'text/html,application/xhtml+xml,application/xml,application/rss+xml,*/*;q=0.8', 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.6' },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location'), u).toString();
        continue;
      }
      if (!res.ok) throw new Error(`Le site a répondu ${res.status}.`);
      // Lecture bornée
      const reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      let truncated = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        chunks.push(value);
        if (size > maxBytes) {
          truncated = true;
          ctrl.abort();
          break;
        }
      }
      const buf = Buffer.concat(chunks);
      return { url: u.toString(), contentType: res.headers.get('content-type') || '', text: decode(buf, res.headers.get('content-type')), truncated };
    } catch (err) {
      if (err.name === 'AbortError' && !res) throw new Error('Le site met trop de temps à répondre.');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Trop de redirections.');
}

function decode(buf, contentType = '') {
  const m = /charset=([\w-]+)/i.exec(contentType || '') || /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(buf.subarray(0, 200).toString('latin1')) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 2048).toString('latin1'));
  const charset = (m?.[1] || 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset === 'iso-8859-1' ? 'latin1' : charset).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

// ---------------------------------------------------------------------------
// Texte : HTML → texte brut, entités, longueur
// ---------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ecirc: 'ê', ocirc: 'ô', laquo: '«', raquo: '»', mdash: '—', ndash: '–', euro: '€' };
function unescapeHtml(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
function plain(html, max = 400) {
  const s = unescapeHtml(
    String(html || '')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/p>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : s;
}
const lighter = (u) => u.replace(/^(https:\/\/cdn\.mos\.cms\.futurecdn\.net\/[\w-]+)-(?:1[2-9]\d\d|[2-9]\d{3})-(\d+)\.(jpe?g|png|webp)$/i, '$1-800-$2.$3');
const httpsOnly = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? lighter(u.trim().replace(/^http:\/\//i, 'https://')) : null);

// ---------------------------------------------------------------------------
// Flux RSS / Atom / YouTube / podcasts
// ---------------------------------------------------------------------------
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#text', removeNSPrefix: false, processEntities: true, htmlEntities: true });
const arr = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const txt = (v) => (v && typeof v === 'object' ? v['#text'] ?? v['@href'] ?? '' : v ?? '');
const dateOf = (...vals) => {
  for (const v of vals) {
    const t = Date.parse(txt(v));
    if (Number.isFinite(t)) return t;
  }
  return null;
};
function durationOf(v) {
  const s = String(txt(v) || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function parseFeed(xml) {
  const doc = parser.parse(xml);
  // Atom (dont YouTube)
  if (doc.feed) {
    const f = doc.feed;
    const isYouTube = Boolean(f['yt:channelId']) || arr(f.entry).some((e) => e['yt:videoId']);
    const link = arr(f.link).find((l) => l['@rel'] === 'alternate') || arr(f.link)[0];
    const items = arr(f.entry).map((e) => {
      const vid = e['yt:videoId'];
      const elink = arr(e.link).find((l) => !l['@rel'] || l['@rel'] === 'alternate') || arr(e.link)[0];
      const group = e['media:group'] || {};
      return {
        title: plain(txt(e.title), 200),
        url: vid ? `https://www.youtube.com/watch?v=${vid}` : txt(elink),
        summary: plain(txt(group['media:description']) || txt(e.summary) || txt(e.content), 400),
        image: httpsOnly(group['media:thumbnail']?.['@url'] || (vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : null)),
        publishedAt: dateOf(e.published, e.updated),
        embedUrl: vid ? `https://www.youtube-nocookie.com/embed/${vid}` : null,
        audioUrl: null,
        duration: null,
      };
    });
    return { kind: isYouTube ? 'video' : 'article', title: plain(txt(f.title), 120), siteUrl: txt(link) || null, image: null, items };
  }
  // RSS 2.0
  const ch = doc.rss?.channel || doc['rdf:RDF']?.channel;
  if (!ch) throw new Error('Ce lien n’est pas un flux RSS, Atom, YouTube ou podcast.');
  const rawItems = arr(ch.item || doc['rdf:RDF']?.item);
  const channelImage = httpsOnly(ch['itunes:image']?.['@href'] || txt(ch.image?.url));
  const audio = (it) => arr(it.enclosure).find((x) => /^audio\//.test(x['@type'] || '') || /\.(mp3|m4a|aac|ogg)(\?|$)/i.test(x['@url'] || ''));
  const isPodcast = rawItems.length > 0 && rawItems.filter((it) => audio(it)).length >= Math.ceil(rawItems.length / 2);
  const items = rawItems.map((it) => {
    const enc = audio(it);
    const img =
      it['itunes:image']?.['@href'] ||
      arr(it['media:content']).find((m) => !m['@medium'] || m['@medium'] === 'image' || /^image\//.test(m['@type'] || ''))?.['@url'] ||
      arr(it['media:thumbnail'])[0]?.['@url'] ||
      arr(it.enclosure).find((x) => /^image\//.test(x['@type'] || ''))?.['@url'] ||
      (/<img[^>]+src=["']([^"']+)["']/i.exec(txt(it['content:encoded']) || txt(it.description) || '') || [])[1];
    const link = txt(it.link) || (it.guid && /^https?:/.test(txt(it.guid)) ? txt(it.guid) : '') || enc?.['@url'] || '';
    return {
      title: plain(txt(it.title), 200),
      url: link.trim(),
      summary: plain(txt(it['itunes:summary']) || txt(it.description) || txt(it['content:encoded']), 400),
      image: httpsOnly(img) || (isPodcast ? channelImage : null),
      publishedAt: dateOf(it.pubDate, it['dc:date']),
      embedUrl: null,
      audioUrl: enc ? httpsOnly(enc['@url']) : null,
      duration: durationOf(it['itunes:duration']),
    };
  });
  return { kind: isPodcast ? 'podcast' : 'article', title: plain(txt(ch.title), 120), siteUrl: txt(ch.link) || null, image: channelImage, items };
}

// Résout ce que l'administration colle : flux, site (lien « alternate »), chaîne YouTube, page Apple Podcasts
async function resolveFeedUrl(raw) {
  const url = raw.trim();
  const u = new URL(url);
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtube.com' && !u.pathname.startsWith('/feeds/')) {
    const direct = /^\/channel\/(UC[\w-]{22})/.exec(u.pathname);
    if (direct) return `https://www.youtube.com/feeds/videos.xml?channel_id=${direct[1]}`;
    const page = await safeFetch(url, { maxBytes: 2.5 * 1024 * 1024 });
    // L'adresse officielle de la chaîne figure en tête de page
    const id = (
      /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/.exec(page.text) ||
      /<meta property="og:url" content="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/.exec(page.text) ||
      /"externalId":"(UC[\w-]{22})"/.exec(page.text) ||
      []
    )[1];
    if (!id) throw new Error('Chaîne YouTube introuvable.');
    return `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
  }
  if (host === 'podcasts.apple.com') {
    const id = (/\/id(\d+)/.exec(u.pathname) || [])[1];
    if (!id) throw new Error('Podcast Apple introuvable.');
    const look = await safeFetch(`https://itunes.apple.com/lookup?id=${id}&entity=podcast`, { accept: 'application/json' });
    const feed = JSON.parse(look.text).results?.[0]?.feedUrl;
    if (!feed) throw new Error('Ce podcast ne publie pas de flux public.');
    return feed;
  }
  return url;
}

// Les flux YouTube répondent parfois « introuvable » au hasard : on réessaie
async function fetchFeed(url) {
  const youtube = /youtube\.com\/feeds\//.test(url);
  for (let attempt = 1; ; attempt++) {
    try {
      return await safeFetch(url, { maxBytes: 3 * 1024 * 1024 });
    } catch (err) {
      if (!youtube || attempt >= 3 || !/répondu (404|5\d\d)/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function loadFeed(raw) {
  let url = await resolveFeedUrl(raw);
  let page = await fetchFeed(url);
  // Page web : on cherche son flux déclaré
  if (!/^\s*(<\?xml|<rss|<feed|<rdf)/i.test(page.text.slice(0, 500))) {
    const alt = /<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/i.exec(page.text);
    const href = alt && (/href=["']([^"']+)["']/i.exec(alt[0]) || [])[1];
    if (!href) throw new Error('Aucun flux trouvé à cette adresse.');
    url = new URL(unescapeHtml(href), page.url).toString();
    page = await safeFetch(url, { maxBytes: 3 * 1024 * 1024 });
  }
  // Très gros podcasts : on ne garde que les épisodes complets du début du flux
  let xml = page.text;
  if (page.truncated) {
    const cut = Math.max(xml.lastIndexOf('</item>'), xml.lastIndexOf('</entry>'));
    if (cut < 0) throw new Error('Flux trop volumineux.');
    const end = xml.lastIndexOf('</entry>') === cut ? '</entry></feed>' : '</item></channel></rss>';
    xml = xml.slice(0, cut) + end;
  }
  const feed = parseFeed(xml);
  return { ...feed, feedUrl: url, items: feed.items.filter((i) => i.title && /^https?:\/\//.test(i.url)) };
}

// Recherche de podcasts par nom (annuaire Apple Podcasts)
async function searchPodcasts(q) {
  const res = await safeFetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=podcast&country=fr&limit=8`, { accept: 'application/json' });
  return (JSON.parse(res.text).results || [])
    .filter((r) => r.feedUrl)
    .map((r) => ({ title: r.collectionName, author: r.artistName, image: httpsOnly(r.artworkUrl600 || r.artworkUrl100), feedUrl: r.feedUrl }));
}

// Rubriques de l'Actu
const TOPICS = [
  ['une', 'À la une'],
  ['monde', 'Monde'],
  ['eco', 'Économie'],
  ['tech', 'Tech'],
  ['science', 'Sciences'],
  ['culture', 'Culture'],
  ['sport', 'Sport'],
  ['planete', 'Planète'],
];
const TOPIC_IDS = new Set(TOPICS.map(([id]) => id));

// Sources proposées au premier lancement (l'administration peut en retirer ou en ajouter)
const DEFAULT_SOURCES = [
  { kind: 'article', topic: 'une', title: 'Le Monde', url: 'https://www.lemonde.fr/rss/une.xml' },
  { kind: 'article', topic: 'une', title: 'France 24', url: 'https://www.france24.com/fr/rss' },
  { kind: 'article', topic: 'une', title: '20 Minutes', url: 'https://www.20minutes.fr/feeds/rss-une.xml' },
  { kind: 'article', topic: 'monde', title: 'Le Monde — International', url: 'https://www.lemonde.fr/international/rss_full.xml' },
  { kind: 'article', topic: 'eco', title: 'France 24 — Économie', url: 'https://www.france24.com/fr/economie/rss' },
  { kind: 'article', topic: 'eco', title: 'Le Monde — Économie', url: 'https://www.lemonde.fr/economie/rss_full.xml' },
  { kind: 'article', topic: 'tech', title: 'Numerama', url: 'https://www.numerama.com/feed/' },
  { kind: 'article', topic: 'tech', title: 'Le Monde — Pixels', url: 'https://www.lemonde.fr/pixels/rss_full.xml' },
  { kind: 'article', topic: 'science', title: 'Le Monde — Sciences', url: 'https://www.lemonde.fr/sciences/rss_full.xml' },
  { kind: 'article', topic: 'culture', title: 'France 24 — Culture', url: 'https://www.france24.com/fr/culture/rss' },
  { kind: 'article', topic: 'culture', title: 'Le Monde — Culture', url: 'https://www.lemonde.fr/culture/rss_full.xml' },
  { kind: 'article', topic: 'sport', title: '20 Minutes — Sport', url: 'https://www.20minutes.fr/feeds/rss-sport.xml' },
  { kind: 'article', topic: 'sport', title: 'Le Monde — Sport', url: 'https://www.lemonde.fr/sport/rss_full.xml' },
  { kind: 'article', topic: 'planete', title: 'Le Monde — Planète', url: 'https://www.lemonde.fr/planete/rss_full.xml' },
  { kind: 'podcast', topic: 'une', title: 'L’Heure du Monde', url: 'https://feeds.acast.com/public/shows/68db9d2509b1c365e44318ca' },
  { kind: 'video', topic: 'une', title: 'Le Monde', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCYpRDnhk5H8h16jpS84uqsA' },
  { kind: 'video', topic: 'monde', title: 'France 24', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCCCPCZNChQdGa9EkATeye4g' },
];

// Sources du Journal d'AURUM déjà présentes dans une base reprise : leur rubrique
const LEGACY_TOPICS = [
  [/france24\.com\/fr\/rss$/, 'une'],
  [/france24\.com\/fr\/economie/, 'eco'],
  [/france24\.com\/fr\/culture/, 'culture'],
  [/robbreport|wallpaper|dezeen/, 'culture'],
  [/UCYpRDnhk5H8h16jpS84uqsA/, 'une'],
  [/UCCCPCZNChQdGa9EkATeye4g/, 'monde'],
  [/UCUsBMOIUl_ad6JUOC16DpmQ/, 'eco'],
  [/UCelkSnSbxvIfjjD01uPHHbg|UCSbY5GF1eSKtT6d32qC7Krw|UCad9XfyHa3dikbSSLyOiguQ|UC0k238zFx-Z8xFH0sxCrPJg/, 'culture'],
  [/acast\.com|audiomeans/, 'une'],
];
const legacyTopic = (url) => LEGACY_TOPICS.find(([re]) => re.test(url))?.[1] || null;

module.exports = { lighter, KINDS, TOPICS, TOPIC_IDS, safeFetch, assertPublicUrl, parseFeed, loadFeed, searchPodcasts, plain, DEFAULT_SOURCES, legacyTopic };

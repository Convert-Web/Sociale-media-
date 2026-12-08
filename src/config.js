'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Charge le fichier .env s'il existe (Node >= 21.7)
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const env = process.env;
const isProd = env.NODE_ENV === 'production';
const port = Number(env.PORT) || 3000;
const stripeSecretKey = env.STRIPE_SECRET_KEY || '';

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'oui', 'on'].includes(String(value).toLowerCase());
}

// Serveurs ICE du LIVE (WebRTC). STUN public par défaut ; un serveur TURN rend le LIVE fiable
// derrière les réseaux d'entreprise et certains opérateurs mobiles (TURN_URL ou ICE_SERVERS).
function iceServers() {
  if (env.ICE_SERVERS) {
    try {
      const list = JSON.parse(env.ICE_SERVERS);
      if (Array.isArray(list) && list.length) return list;
    } catch {
      console.warn('ICE_SERVERS ignoré : JSON invalide.');
    }
  }
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (env.TURN_URL) {
    list.push({ urls: env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean), username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' });
  }
  return list;
}

// Nombre entier positif ou nul réglé chez l'hébergeur (vide ou illisible : valeur par défaut)
const whole = (value, fallback) => (/^\s*\d+\s*$/.test(value || '') ? Number(value) : fallback);

const config = {
  isProd,
  port,
  // L'application s'appelle AURUM (l'ancien nom « Vibz », s'il est encore réglé chez l'hébergeur, est remplacé)
  appName: env.APP_NAME && env.APP_NAME.trim().toLowerCase() !== 'vibz' ? env.APP_NAME.trim() : 'AURUM',
  // Version déployée (change à chaque mise en ligne) : rafraîchit l'application gardée sur le téléphone
  version: env.VERCEL_GIT_COMMIT_SHA || env.VERCEL_DEPLOYMENT_ID || env.APP_VERSION || `local-${Date.now()}`,
  baseUrl: (
    env.BASE_URL ||
    env.RENDER_EXTERNAL_URL ||
    (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '') ||
    `http://localhost:${port}`
  ).replace(/\/$/, ''),
  dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
  databasePath: env.DATABASE_PATH || '',
  currency: (env.CURRENCY || 'eur').toLowerCase(),
  // Espace réservé aux vidéos dans la base (Turso gratuit : 5 Go au total)
  videoStorageBytes: (Number(env.VIDEO_STORAGE_MB) || 3000) * 1024 * 1024,
  // Durée de vie des vidéos publiées, en heures ; 0 (par défaut) : gardées tant que leur auteur ne les supprime pas
  videoTtlHours: Math.max(0, Number(env.VIDEO_TTL_HOURS) || 0),
  // Poids maximal d'une vidéo (publiée telle que filmée, en qualité d'origine) : 250 Mo par défaut
  videoMaxBytes: Math.max(10, Number(env.VIDEO_MAX_MB) || 250) * 1024 * 1024,
  // Durée maximale d'une vidéo, en secondes (3 minutes par défaut, 10 minutes au plus)
  videoMaxSeconds: Math.min(600, Math.max(15, Number(env.VIDEO_MAX_SECONDS) || 180)),
  stripe: {
    secretKey: stripeSecretKey,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  },
  // Achats de pièces simulés : uniquement sur l'ordinateur de développement, jamais en ligne
  demoPayments: !isProd && bool(env.DEMO_PAYMENTS, !stripeSecretKey),
  adminEmails: (env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  smtp: {
    url: env.SMTP_URL || '',
    from: env.MAIL_FROM || 'AURUM <no-reply@aurum.local>',
  },
  // Traduction : DeepL si une clé est fournie, sinon MyMemory (gratuit, sans compte).
  translate: {
    deeplKey: env.DEEPL_API_KEY || '',
    email: env.TRANSLATE_EMAIL || '',
  },
  mail: {
    brevoKey: env.BREVO_API_KEY || '',
    cronSecret: env.CRON_SECRET || '',
  },
  // Téléphone à l'inscription (un compte par numéro). Vérification par SMS : désactivée par défaut,
  // chaque SMS étant payant (SMS_VERIFICATION=1 et BREVO_API_KEY avec des crédits SMS)
  phone: {
    secret: env.PHONE_SECRET || '',
    verify: bool(env.SMS_VERIFICATION, false),
    sender: (env.SMS_SENDER || 'AURUM').slice(0, 11),
    dailyLimit: Math.max(1, Number(env.SMS_DAILY_LIMIT) || 100),
    // Indicatifs vers lesquels un SMS peut partir (France, outre-mer, Belgique, Suisse, Luxembourg, Monaco)
    countries: (env.SMS_COUNTRIES || '33,262,590,594,596,32,41,352,377').split(',').map((c) => c.replace(/\D/g, '')).filter(Boolean),
  },
  // Code de confirmation envoyé par courriel à l'inscription (gratuit avec Brevo ou un serveur SMTP).
  // Désactivé par défaut : à activer (EMAIL_VERIFICATION=1) une fois le courriel d'essai reçu.
  // Plafond de codes par jour : l'offre gratuite de Brevo envoie 300 courriels par jour en tout.
  emailVerification: bool(env.EMAIL_VERIFICATION, false),
  emailCodeDailyLimit: Math.max(1, whole(env.EMAIL_CODE_DAILY_LIMIT, 120)),
  // Publication masquée (en attendant la décision de l'administration) dès que ce nombre de
  // personnes différentes l'a signalée ; 0 : jamais masquée automatiquement
  reportsToHide: whole(env.REPORTS_TO_HIDE, 3),
  // Pièces offertes à la personne qui invite quand son ami crée un compte (0 : pas de récompense),
  // avec un plafond par 24 h et au total contre les faux comptes
  invite: {
    coins: whole(env.INVITE_REWARD_COINS, 20),
    perDay: whole(env.INVITE_REWARD_DAILY, 5),
    max: whole(env.INVITE_REWARD_MAX, 50),
  },
  cookieSecure: bool(env.COOKIE_SECURE, isProd),
  trustProxy: bool(env.TRUST_PROXY, isProd),
  rateLimit: bool(env.RATE_LIMIT, true),
  // « sse » : connexion permanente ; « poll » : rafraîchissement régulier
  // (obligatoire sur les hébergeurs « serverless » comme Vercel).
  realtime: env.REALTIME === 'sse' || env.REALTIME === 'poll' ? env.REALTIME : env.VERCEL ? 'poll' : 'sse',
  // Sans connexion permanente (Vercel) : évènements instantanés par Ably (offre gratuite) si une clé
  // d'API est réglée (ABLY_API_KEY) ; sans clé, relecture régulière
  ably: { key: (env.ABLY_API_KEY || '').trim() },
  // Cloudflare R2 : vidéos envoyées et lues directement depuis R2 (10 Go gratuits). Sans ces
  // réglages, elles restent dans la base. Plafond par défaut 9,5 Go et 900 000 opérations
  // d'écriture par mois (gratuit : 10 Go et 1 million) : au-delà, les vidéos repartent dans la base.
  r2: {
    accountId: (env.R2_ACCOUNT_ID || '').trim(),
    accessKeyId: (env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (env.R2_SECRET_ACCESS_KEY || '').trim(),
    bucket: (env.R2_BUCKET || '').trim(),
    endpoint: (env.R2_ENDPOINT || '').trim().replace(/\/$/, ''),
    maxBytes: Math.round(Math.max(0.1, Number(env.R2_MAX_GB) || 9.5) * 1e9),
    maxOpsA: Math.max(1000, Number(env.R2_MAX_WRITES) || 900000),
  },
  // Cloudflare Realtime (LIVE) : relais TURN (CF_TURN_KEY_ID, CF_TURN_KEY_API_TOKEN) et diffusion
  // SFU (CF_SFU_APP_ID, CF_SFU_APP_SECRET), 1 000 Go gratuits par mois à eux deux. Plafond par
  // défaut 900 Go estimés : au-delà, les nouveaux spectateurs reçoivent l'image du créateur.
  cfRealtime: {
    turnKeyId: (env.CF_TURN_KEY_ID || '').trim(),
    turnToken: (env.CF_TURN_KEY_API_TOKEN || '').trim(),
    appId: (env.CF_SFU_APP_ID || '').trim(),
    appSecret: (env.CF_SFU_APP_SECRET || '').trim(),
    maxBytes: Math.round(Math.max(1, Number(env.CF_REALTIME_MAX_GB) || 900) * 1e9),
  },
  // LIVE : serveurs ICE et nombre de spectateurs par LIVE. Sans diffusion Cloudflare, chaque
  // spectateur reçoit l'image directement du téléphone du créateur (25 par défaut) ; avec, le
  // créateur l'envoie une seule fois (300 par défaut).
  ice: iceServers(),
  liveMaxViewers: Math.max(1, Number(env.LIVE_MAX_VIEWERS) || 25),
  liveMaxViewersSfu: Math.max(1, Number(env.LIVE_MAX_VIEWERS_SFU) || 300),
  // Contenu de démonstration ajouté automatiquement au premier démarrage (développement uniquement)
  seedDemo: bool(env.SEED_DEMO, false),
};

if (!config.databasePath) {
  // Continuité : une base locale d'AURUM existante est reprise (ses comptes deviennent privés)
  const legacy = path.join(config.dataDir, 'aurum.db');
  const fresh = path.join(config.dataDir, 'vibz.db');
  config.databasePath = !fs.existsSync(fresh) && fs.existsSync(legacy) ? legacy : fresh;
}
// Base de données : Turso (gratuit, en ligne) si configuré, sinon fichier SQLite local.
config.database = {
  url: env.TURSO_DATABASE_URL || env.DATABASE_URL || `file:${config.databasePath}`,
  authToken: env.TURSO_AUTH_TOKEN || env.DATABASE_AUTH_TOKEN || '',
};

module.exports = config;

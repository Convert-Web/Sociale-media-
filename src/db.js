'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Schéma de Vibz. Les tables gardent les noms de l'ancienne application (AURUM) : une base
// existante est reprise telle quelle et complétée (colonnes ajoutées, migration ci-dessous).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  username            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email               TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash       TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  bio                 TEXT NOT NULL DEFAULT '',
  website             TEXT NOT NULL DEFAULT '',
  avatar              TEXT,
  is_admin            INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  verified_at         INTEGER,
  is_bot              INTEGER NOT NULL DEFAULT 0,
  login_failures      INTEGER NOT NULL DEFAULT 0,
  login_locked_until  INTEGER,
  lang                TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_resets (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

-- Paiements (achats de pièces) : la référence du prestataire est unique (pas de double crédit)
CREATE TABLE IF NOT EXISTS payments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  provider      TEXT NOT NULL,
  provider_ref  TEXT NOT NULL UNIQUE,
  amount_cents  INTEGER NOT NULL,
  currency      TEXT NOT NULL,
  status        TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

-- Publications : vidéo (video_id), photos (image + post_media) ou texte
CREATE TABLE IF NOT EXISTS posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL DEFAULT '',
  image       TEXT,
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER,
  flagged     TEXT,
  video_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, id);

CREATE TABLE IF NOT EXISTS post_media (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id   INTEGER NOT NULL,
  url       TEXT NOT NULL,
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_post_media_post ON post_media(post_id, position);

CREATE TABLE IF NOT EXISTS likes (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id     INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  reaction    TEXT NOT NULL DEFAULT 'love',
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id);

-- Favoris
CREATE TABLE IF NOT EXISTS bookmarks (
  user_id     INTEGER NOT NULL,
  post_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_post ON bookmarks(post_id);

CREATE TABLE IF NOT EXISTS comments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id     INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  flagged     TEXT,
  parent_id   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, id);
CREATE INDEX IF NOT EXISTS idx_comments_user ON comments(user_id, created_at);

CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id  INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_comment_likes_user ON comment_likes(user_id);

-- Anciens noms d'utilisateur : les anciens liens mènent encore au compte
CREATE TABLE IF NOT EXISTS username_history (
  old_username  TEXT NOT NULL COLLATE NOCASE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  changed_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_username_history ON username_history(old_username, changed_at);

-- Présence sans connexion permanente (hébergement serverless) : vu pour la dernière fois, « écrit… »
CREATE TABLE IF NOT EXISTS presence (
  user_id    INTEGER PRIMARY KEY,
  seen_at    INTEGER NOT NULL,
  typing_to  INTEGER,
  typing_at  INTEGER
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (follower_id, followee_id)
);
CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id);

-- Comptes privés : demandes d'abonnement en attente
CREATE TABLE IF NOT EXISTS follow_requests (
  requester_id  INTEGER NOT NULL,
  target_id     INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (requester_id, target_id)
);
CREATE INDEX IF NOT EXISTS idx_follow_requests_target ON follow_requests(target_id, created_at);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  read_at       INTEGER,
  flagged       TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id, read_at);

-- Réactions aux messages privés : une par personne et par message
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id  INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  emoji       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_message_reactions_user ON message_reactions(user_id);

-- Flammes des messages privés (une ligne par personne et par paire) : record, palier déjà fêté,
-- rallumage déjà fêté, dernier rappel du soir
CREATE TABLE IF NOT EXISTS flames (
  user_id      INTEGER NOT NULL,
  other_id     INTEGER NOT NULL,
  best         INTEGER NOT NULL DEFAULT 0,
  best_at      INTEGER,
  best_start   TEXT,
  record_new   INTEGER NOT NULL DEFAULT 0,
  seen_level   INTEGER NOT NULL DEFAULT 0,
  seen_start   TEXT,
  seen_revive  TEXT,
  reminded     TEXT,
  PRIMARY KEY (user_id, other_id)
);

-- Groupes de discussion (comme sur WhatsApp). everyone = 1 : le groupe « Tout le monde » 🗺️, un seul,
-- où chaque compte se trouve d'office (sa place est créée à sa première visite)
CREATE TABLE IF NOT EXISTS chat_groups (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  emoji        TEXT NOT NULL DEFAULT '💬',
  owner_id     INTEGER,
  everyone     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_groups_everyone ON chat_groups(everyone) WHERE everyone = 1;
CREATE INDEX IF NOT EXISTS idx_chat_groups_owner ON chat_groups(owner_id, created_at);

-- Membres : rôle (admin, member, ou out : exclu du groupe « Tout le monde » par l'administration),
-- messages visibles après since_id (arrivée dans le groupe), lus jusqu'à read_id, sourdine
CREATE TABLE IF NOT EXISTS chat_members (
  group_id   INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  role       TEXT NOT NULL DEFAULT 'member',
  joined_at  INTEGER NOT NULL,
  since_id   INTEGER NOT NULL DEFAULT 0,
  read_id    INTEGER NOT NULL DEFAULT 0,
  muted      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members(user_id);

-- Messages des groupes ; sender_id vide : évènement du groupe (création, arrivée, départ…, event en JSON)
CREATE TABLE IF NOT EXISTS chat_messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id     INTEGER NOT NULL,
  sender_id    INTEGER,
  body         TEXT NOT NULL DEFAULT '',
  event        TEXT,
  flagged      TEXT,
  post_id      INTEGER,
  video_id     TEXT,
  image        TEXT,
  image_ratio  REAL,
  reply_to     INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER,
  deleted_at   INTEGER,
  deleted_by   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_group ON chat_messages(group_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_sender ON chat_messages(sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_video ON chat_messages(video_id) WHERE video_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_updated ON chat_messages(group_id, updated_at) WHERE updated_at IS NOT NULL;

-- Réactions aux messages des groupes : une par personne et par message
CREATE TABLE IF NOT EXISTS chat_reactions (
  message_id  INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  emoji       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_reactions_user ON chat_reactions(user_id);

CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  post_id     INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  read_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, id);

CREATE TABLE IF NOT EXISTS stories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  media       TEXT NOT NULL,
  caption     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  video_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_stories_expiry ON stories(expires_at);
CREATE INDEX IF NOT EXISTS idx_stories_user ON stories(user_id, id);

CREATE TABLE IF NOT EXISTS story_views (
  story_id   INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  viewed_at  INTEGER NOT NULL,
  PRIMARY KEY (story_id, user_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id  INTEGER NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    INTEGER NOT NULL,
  reason       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  resolved_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reports_open ON reports(resolved_at, id);

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id  INTEGER NOT NULL,
  blocked_id  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);

-- Vidéos, stockées en morceaux de 1 Mo (hébergement gratuit : Vercel + Turso)
CREATE TABLE IF NOT EXISTS videos (
  id          TEXT PRIMARY KEY,
  owner_id    INTEGER NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  duration    REAL,
  width       INTEGER,
  height      INTEGER,
  poster      TEXT,
  chunks      INTEGER NOT NULL,
  complete    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  meta        TEXT
);
CREATE INDEX IF NOT EXISTS idx_videos_owner ON videos(owner_id, created_at);
CREATE TABLE IF NOT EXISTS video_chunks (
  video_id  TEXT NOT NULL,
  idx       INTEGER NOT NULL,
  data      BLOB NOT NULL,
  PRIMARY KEY (video_id, idx)
);

-- Vues : une ligne par spectateur connecté (lectures, temps regardé, part de la vidéo vue)
CREATE TABLE IF NOT EXISTS video_views (
  post_id     INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_video_views_user ON video_views(user_id);

-- Partages : un par personne et par publication (le compteur ne se gonfle pas en boucle)
CREATE TABLE IF NOT EXISTS post_shares (
  post_id     INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_post_shares_user ON post_shares(user_id);

-- Lectures par jour et par vidéo (statistiques des créateurs)
CREATE TABLE IF NOT EXISTS view_days (
  post_id   INTEGER NOT NULL,
  day       TEXT NOT NULL,
  plays     INTEGER NOT NULL DEFAULT 0,
  watch_ms  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (post_id, day)
);

-- Sons : le son original d'une vidéo, réutilisable par tous (« Utiliser ce son »)
CREATE TABLE IF NOT EXISTS sounds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  author_id   INTEGER NOT NULL,
  post_id     INTEGER,
  video_id    TEXT,
  duration    REAL,
  cover       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sounds_post ON sounds(post_id);
CREATE INDEX IF NOT EXISTS idx_sounds_author ON sounds(author_id);

CREATE TABLE IF NOT EXISTS sound_favorites (
  user_id     INTEGER NOT NULL,
  sound_id    INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, sound_id)
);

-- #hashtags des descriptions (recherche, pages des hashtags, tendances, algorithme)
CREATE TABLE IF NOT EXISTS post_tags (
  post_id  INTEGER NOT NULL,
  tag      TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (post_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags(tag, post_id);

CREATE TABLE IF NOT EXISTS reposts (
  user_id     INTEGER NOT NULL,
  post_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_reposts_post ON reposts(post_id);
CREATE INDEX IF NOT EXISTS idx_reposts_time ON reposts(user_id, created_at);

-- « Pas intéressé » (post_id) et créateurs masqués (post_id = 0)
CREATE TABLE IF NOT EXISTS not_interested (
  user_id     INTEGER NOT NULL,
  post_id     INTEGER NOT NULL,
  author_id   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, post_id, author_id)
);

-- Centres d'intérêt appris par l'algorithme « Pour toi » (hashtags, créateurs, sons, catégories)
CREATE TABLE IF NOT EXISTS interests (
  user_id     INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  score       REAL NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, key)
);

-- LIVE
CREATE TABLE IF NOT EXISTS lives (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER,
  last_beat      INTEGER NOT NULL,
  peak_viewers   INTEGER NOT NULL DEFAULT 0,
  viewers_total  INTEGER NOT NULL DEFAULT 0,
  likes          INTEGER NOT NULL DEFAULT 0,
  diamonds       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lives_user ON lives(user_id, ended_at);
CREATE INDEX IF NOT EXISTS idx_lives_open ON lives(ended_at, started_at);

CREATE TABLE IF NOT EXISTS live_viewers (
  live_id    INTEGER NOT NULL,
  peer       TEXT NOT NULL,
  user_id    INTEGER,
  joined_at  INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  PRIMARY KEY (live_id, peer)
);

-- Signalisation WebRTC par simple requête (fonctionne aussi sur Vercel, sans connexion permanente)
CREATE TABLE IF NOT EXISTS live_signals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  live_id     INTEGER NOT NULL,
  peer        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  sdp         TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  taken_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_live_signals ON live_signals(live_id, kind, taken_at);

-- Fil du LIVE : commentaires, arrivées, cœurs, cadeaux, abonnements
CREATE TABLE IF NOT EXISTS live_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  live_id     INTEGER NOT NULL,
  user_id     INTEGER,
  type        TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  gift        TEXT,
  count       INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_events ON live_events(live_id, id);

-- Portefeuille : pièces achetées et dépensées, diamants reçus
CREATE TABLE IF NOT EXISTS wallet_tx (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  coins       INTEGER NOT NULL DEFAULT 0,
  diamonds    INTEGER NOT NULL DEFAULT 0,
  other_id    INTEGER,
  live_id     INTEGER,
  post_id     INTEGER,
  gift        TEXT,
  ref         TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallet_user ON wallet_tx(user_id, id);

CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- L'Actu : sources suivies (flux RSS, podcasts, chaînes YouTube) et éléments lus dans ces flux
-- (titre, court résumé du média, image, lien : jamais l'article lui-même). Mêmes tables que le
-- Journal d'AURUM : une base reprise garde ses sources.
CREATE TABLE IF NOT EXISTS journal_sources (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  kind             TEXT NOT NULL,
  title            TEXT NOT NULL,
  url              TEXT NOT NULL UNIQUE,
  site_url         TEXT,
  image            TEXT,
  created_at       INTEGER NOT NULL,
  last_fetched_at  INTEGER,
  last_error       TEXT
);
CREATE TABLE IF NOT EXISTS journal_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id     INTEGER,
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL DEFAULT '',
  url           TEXT NOT NULL UNIQUE,
  image         TEXT,
  audio_url     TEXT,
  embed_url     TEXT,
  duration      INTEGER,
  site_name     TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  author_id     INTEGER,
  featured_at   INTEGER,
  published_at  INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journal_items_kind ON journal_items(kind, published_at);
CREATE INDEX IF NOT EXISTS idx_journal_items_source ON journal_items(source_id, published_at);

-- Erreurs survenues dans les navigateurs (anonymes) : suivi par l'administration
CREATE TABLE IF NOT EXISTS client_errors (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  message  TEXT NOT NULL,
  stack    TEXT NOT NULL DEFAULT '',
  path     TEXT NOT NULL DEFAULT '',
  device   TEXT NOT NULL DEFAULT '',
  version  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_client_errors_at ON client_errors(at);

-- Mesure d'audience : totaux anonymes par jour (aucun identifiant)
CREATE TABLE IF NOT EXISTS analytics_daily (
  day   TEXT NOT NULL,
  kind  TEXT NOT NULL,
  key   TEXT NOT NULL,
  n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, key)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

-- Traductions déjà faites (un texte n'est traduit qu'une fois)
CREATE TABLE IF NOT EXISTS translations (
  key         TEXT PRIMARY KEY,
  lang        TEXT NOT NULL,
  source      TEXT,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Le Sujet du jour : un sujet par jour, ouvert de 19 h à 19 h (heure de Paris), choisi tout seul ou
-- programmé par l'administration (sujet partenaire, avec un lot) ; l'Or du jour va à la réponse la plus aimée
CREATE TABLE IF NOT EXISTS subjects (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  day             TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'fun',
  pool_key        TEXT,
  journal_id      INTEGER,
  sponsor         TEXT,
  prize           TEXT,
  planned_by      INTEGER,
  opens_at        INTEGER NOT NULL,
  closes_at       INTEGER NOT NULL,
  notified_at     INTEGER,
  winner_post_id  INTEGER,
  settled_at      INTEGER,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subjects_settle ON subjects(settled_at, closes_at);

-- Vérification du téléphone à l'inscription : codes envoyés par SMS et envois des dernières 24 h
-- (empreintes seulement, jamais le numéro)
CREATE TABLE IF NOT EXISTS phone_codes (
  phone_hash  TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sms_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  phone_hash  TEXT NOT NULL,
  ip_hash     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sms_log_at ON sms_log(created_at);

-- Confirmation de l'adresse e-mail à l'inscription (EMAIL_VERIFICATION=1) : codes envoyés par
-- courriel et envois des dernières 24 h (empreintes seulement)
CREATE TABLE IF NOT EXISTS email_codes (
  email_hash  TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS email_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email_hash  TEXT NOT NULL,
  ip_hash     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_log_at ON email_log(created_at);

-- Pièces gagnées grâce aux invitations. Une ligne par numéro de téléphone (empreinte), gardée même
-- après suppression du compte invité : un même numéro ne rapporte qu'une fois
CREATE TABLE IF NOT EXISTS invite_rewards (
  phone_hash  TEXT PRIMARY KEY,
  inviter_id  INTEGER,
  invitee_id  INTEGER,
  coins       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invite_rewards ON invite_rewards(inviter_id, created_at);

-- Vidéos rangées dans Cloudflare R2 à effacer (ou envois à abandonner) : gardées ici jusqu'à ce
-- que R2 confirme, pour ne jamais laisser de fichier orphelin (place payante au-delà de 10 Go)
CREATE TABLE IF NOT EXISTS r2_trash (
  key         TEXT NOT NULL,
  upload_id   TEXT NOT NULL DEFAULT '',
  tries       INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, upload_id)
);

-- Photos envoyées (stockées dans la base : les hébergeurs gratuits effacent leurs fichiers)
CREATE TABLE IF NOT EXISTS media (
  id          TEXT PRIMARY KEY,
  mime        TEXT NOT NULL,
  data        BLOB NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
`;

// Accès à la base : fichier SQLite local en développement, Turso (libSQL) en ligne.
// Toutes les fonctions renvoient des promesses.
function wrap(executor) {
  const args = (params) => params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));
  return {
    async get(sql, ...params) {
      const r = await executor.execute({ sql, args: args(params) });
      return r.rows[0];
    },
    async all(sql, ...params) {
      const r = await executor.execute({ sql, args: args(params) });
      return r.rows;
    },
    async run(sql, ...params) {
      const r = await executor.execute({ sql, args: args(params) });
      return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid == null ? undefined : Number(r.lastInsertRowid) };
    },
  };
}

// Colonnes de Vibz absentes d'une base plus ancienne : ajoutées seulement si besoin.
const COLUMNS = [
  // Comptes
  ['users', 'private_account', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'show_liked', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'dm_policy', "TEXT NOT NULL DEFAULT 'everyone'"],
  ['users', 'banned_at', 'INTEGER'],
  ['users', 'coins', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'diamonds', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'is_demo', 'INTEGER NOT NULL DEFAULT 0'],
  // Invitation : le compte qui a fait venir celui-ci (lien « Rejoins-moi sur AURUM »)
  ['users', 'referrer_id', 'INTEGER'],
  ['users', 'notify_prefs', "TEXT NOT NULL DEFAULT '{}'"],
  ['users', 'onboarded_at', 'INTEGER'],
  // Fil « Pour toi » personnalisé (0 : classement sans centres d'intérêt, règlement DSA)
  ['users', 'personalized', 'INTEGER NOT NULL DEFAULT 1'],
  // Compte venu d'AURUM déjà rendu privé (une seule fois : ensuite, chacun choisit)
  ['users', 'legacy_checked', 'INTEGER NOT NULL DEFAULT 0'],
  // Téléphone (empreinte, jamais le numéro) : un compte par numéro. Vide pour les comptes plus anciens
  ['users', 'phone_hash', 'TEXT'],
  ['users', 'phone_verified_at', 'INTEGER'],
  // Adresse e-mail confirmée par un code (inscriptions faites avec EMAIL_VERIFICATION=1)
  ['users', 'email_verified_at', 'INTEGER'],
  // Publications
  ['posts', 'sound_id', 'INTEGER'],
  ['posts', 'privacy', "TEXT NOT NULL DEFAULT 'public'"],
  ['posts', 'allow_comments', 'INTEGER NOT NULL DEFAULT 1'],
  ['posts', 'allow_duet', 'INTEGER NOT NULL DEFAULT 1'],
  ['posts', 'allow_stitch', 'INTEGER NOT NULL DEFAULT 1'],
  ['posts', 'allow_download', 'INTEGER NOT NULL DEFAULT 1'],
  ['posts', 'category', 'TEXT'],
  ['posts', 'fx', 'TEXT'],
  ['posts', 'bg', 'TEXT'],
  ['posts', 'duet_of', 'INTEGER'],
  ['posts', 'stitch_of', 'INTEGER'],
  ['posts', 'pinned_at', 'INTEGER'],
  ['posts', 'pinned_comment_id', 'INTEGER'],
  ['posts', 'guest_views', 'INTEGER NOT NULL DEFAULT 0'],
  ['posts', 'share_count', 'INTEGER NOT NULL DEFAULT 0'],
  // Vidéo qui réagit à une actualité (« Réagir en vidéo »)
  ['posts', 'journal_id', 'INTEGER'],
  // Réponse au Sujet du jour
  ['posts', 'subject_id', 'INTEGER'],
  // Rubrique d'une source et de ses éléments (À la une, Monde, Tech…)
  ['journal_sources', 'topic', 'TEXT'],
  ['journal_items', 'topic', 'TEXT'],
  // Vues détaillées
  ['video_views', 'plays', 'INTEGER NOT NULL DEFAULT 1'],
  ['video_views', 'watch_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['video_views', 'ratio', 'REAL NOT NULL DEFAULT 0'],
  ['video_views', 'updated_at', 'INTEGER'],
  // Messages : vidéo partagée
  ['messages', 'post_id', 'INTEGER'],
  // Messages : vidéo envoyée en message privé (visible des deux personnes seulement)
  ['messages', 'video_id', 'TEXT'],
  // Notifications : commentaire, LIVE, extrait
  ['notifications', 'comment_id', 'INTEGER'],
  ['notifications', 'live_id', 'INTEGER'],
  ['notifications', 'body', 'TEXT'],
  // Paiements : pièces achetées
  ['payments', 'coins', 'INTEGER NOT NULL DEFAULT 0'],
  // Photos : compte qui les a envoyées (publication en plusieurs fois)
  ['media', 'owner_id', 'INTEGER'],
  // Vues : dernière lecture comptée et dernier temps regardé relevé (compteurs non gonflables)
  ['video_views', 'last_play_at', 'INTEGER'],
  ['video_views', 'last_watch_at', 'INTEGER'],
  // Stories : « j'aime » (vu par l'auteur dans la liste des vues)
  ['story_views', 'liked_at', 'INTEGER'],
  // Messages 2.0 : réponse à une story, réponse citée, message retiré pour tous, photo (servie
  // aux deux personnes seulement), dernière modification (réaction, retrait) pour la relecture
  ['messages', 'story_id', 'INTEGER'],
  ['messages', 'reply_to', 'INTEGER'],
  ['messages', 'deleted_at', 'INTEGER'],
  ['messages', 'updated_at', 'INTEGER'],
  ['messages', 'image', 'TEXT'],
  ['messages', 'image_ratio', 'REAL'],
  // Photo réservée à une conversation : jamais servie par l'adresse publique /media
  ['media', 'private', 'INTEGER NOT NULL DEFAULT 0'],
  // 1 : photo envoyée, pas encore publiée (effacée après 24 h)
  ['media', 'pending', 'INTEGER NOT NULL DEFAULT 0'],
  // Part offerte (invitations) des pièces d'un compte, et de chaque cadeau : à distinguer des pièces
  // achetées si les diamants sont un jour payés aux créateurs
  ['users', 'bonus_coins', 'INTEGER NOT NULL DEFAULT 0'],
  ['wallet_tx', 'bonus', 'INTEGER NOT NULL DEFAULT 0'],
  // « écrit… » dans un groupe (sans connexion permanente)
  ['presence', 'typing_group', 'INTEGER'],
  // Compteurs d'une publication tenus à jour par la base elle-même (voir COUNTERS) : le fil et
  // les cartes les lisent directement au lieu de tout recompter à chaque affichage
  ['posts', 'n_likes', 'INTEGER NOT NULL DEFAULT 0'],
  ['posts', 'n_comments', 'INTEGER NOT NULL DEFAULT 0'],
  ['posts', 'n_saves', 'INTEGER NOT NULL DEFAULT 0'],
  ['posts', 'n_reposts', 'INTEGER NOT NULL DEFAULT 0'],
  ['posts', 'n_views', 'INTEGER NOT NULL DEFAULT 0'], // spectateurs (comptes)
  ['posts', 'n_plays', 'INTEGER NOT NULL DEFAULT 0'], // lectures de ces comptes
  ['posts', 'n_watched', 'INTEGER NOT NULL DEFAULT 0'], // spectateurs dont le temps regardé est connu
  ['posts', 'ratio_sum', 'REAL NOT NULL DEFAULT 0'], // somme de leurs parts regardées
  // 1 : publication masquée en attendant la décision de l'administration (plusieurs signalements,
  // ou image repérée par le contrôle automatique) : seuls son auteur et l'administration la voient
  ['posts', 'held', 'INTEGER NOT NULL DEFAULT 0'],
  // Vidéos : où elles sont rangées ('db' : morceaux dans la base ; 'r2' : Cloudflare R2), et envoi
  // R2 en cours (identifiant de l'envoi en plusieurs parties, y compris pendant un déplacement)
  ['videos', 'storage', "TEXT NOT NULL DEFAULT 'db'"],
  ['videos', 'upload_id', 'TEXT'],
  // LIVE avec Cloudflare Realtime : session de diffusion du créateur (en préparation, puis en
  // service), temps regardé par Cloudflare (estimation de la consommation) ; pour chaque spectateur,
  // le chemin de l'image ('sfu' : diffusion ; 'relay' : relais TURN) et sa session de réception
  ['lives', 'sfu_pending', 'TEXT'],
  ['lives', 'sfu_session', 'TEXT'],
  ['lives', 'billed_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['live_viewers', 'via', 'TEXT'],
  ['live_viewers', 'sfu_session', 'TEXT'],
  ['live_viewers', 'sfu_from', 'TEXT'],
];

// Compteurs des publications : chaque ajout ou retrait (J'aime, commentaire, favori, republication,
// vue) met à jour la publication dans la même écriture, y compris les suppressions en cascade.
// Un doublon ignoré (INSERT OR IGNORE) ne compte pas.
const COUNTER_TABLES = [['likes', 'n_likes'], ['comments', 'n_comments'], ['bookmarks', 'n_saves'], ['reposts', 'n_reposts']];
const WATCHED = (r) => `(CASE WHEN ${r}.watch_ms > 0 THEN 1 ELSE 0 END)`;
const RATIO = (r) => `(CASE WHEN ${r}.watch_ms > 0 THEN ${r}.ratio ELSE 0 END)`;
const COUNTERS = `
${COUNTER_TABLES.map(([t, c]) => `
CREATE TRIGGER IF NOT EXISTS trg_${t}_count_ins AFTER INSERT ON ${t} BEGIN
  UPDATE posts SET ${c} = ${c} + 1 WHERE id = NEW.post_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_${t}_count_del AFTER DELETE ON ${t} BEGIN
  UPDATE posts SET ${c} = MAX(0, ${c} - 1) WHERE id = OLD.post_id;
END;`).join('')}
CREATE TRIGGER IF NOT EXISTS trg_views_count_ins AFTER INSERT ON video_views BEGIN
  UPDATE posts SET n_views = n_views + 1, n_plays = n_plays + NEW.plays,
    n_watched = n_watched + ${WATCHED('NEW')}, ratio_sum = ratio_sum + ${RATIO('NEW')}
  WHERE id = NEW.post_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_views_count_upd AFTER UPDATE OF plays, watch_ms, ratio ON video_views
WHEN NEW.plays != OLD.plays OR NEW.watch_ms != OLD.watch_ms OR NEW.ratio != OLD.ratio BEGIN
  UPDATE posts SET n_plays = MAX(0, n_plays + NEW.plays - OLD.plays),
    n_watched = MAX(0, n_watched + ${WATCHED('NEW')} - ${WATCHED('OLD')}),
    ratio_sum = MAX(0, ratio_sum + ${RATIO('NEW')} - ${RATIO('OLD')})
  WHERE id = NEW.post_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_views_count_del AFTER DELETE ON video_views BEGIN
  UPDATE posts SET n_views = MAX(0, n_views - 1), n_plays = MAX(0, n_plays - OLD.plays),
    n_watched = MAX(0, n_watched - ${WATCHED('OLD')}), ratio_sum = MAX(0, ratio_sum - ${RATIO('OLD')})
  WHERE id = OLD.post_id;
END;
CREATE INDEX IF NOT EXISTS idx_posts_likes ON posts(n_likes);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at);
`;

// Compteurs recalculés une fois pour toutes les publications déjà là (puis tenus à jour par COUNTERS)
async function countAll(client) {
  const done = await client.execute("SELECT 1 FROM settings WHERE key = 'vibz:counters-v1'");
  if (done.rows.length) return;
  await client.execute(`UPDATE posts SET
    n_likes = (SELECT COUNT(*) FROM likes WHERE post_id = posts.id),
    n_comments = (SELECT COUNT(*) FROM comments WHERE post_id = posts.id),
    n_saves = (SELECT COUNT(*) FROM bookmarks WHERE post_id = posts.id),
    n_reposts = (SELECT COUNT(*) FROM reposts WHERE post_id = posts.id),
    n_views = (SELECT COUNT(*) FROM video_views WHERE post_id = posts.id),
    n_plays = (SELECT COALESCE(SUM(plays), 0) FROM video_views WHERE post_id = posts.id),
    n_watched = (SELECT COUNT(*) FROM video_views WHERE post_id = posts.id AND watch_ms > 0),
    ratio_sum = (SELECT COALESCE(SUM(ratio), 0) FROM video_views WHERE post_id = posts.id AND watch_ms > 0)`);
  await client.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('vibz:counters-v1', '1')");
}

async function migrate(client) {
  // Toutes les colonnes existantes en une seule requête (démarrage rapide sur Vercel)
  const { rows } = await client.execute(
    "SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table'",
  );
  const have = new Set(rows.map((r) => `${r.t}.${r.c}`));
  for (const [table, column, ddl] of COLUMNS) {
    if (!have.has(`${table}.${column}`)) {
      try {
        await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      } catch (err) {
        // Deux démarrages simultanés (mise en ligne sur Vercel) : la colonne vient d'être ajoutée par l'autre
        if (!/duplicate column/i.test(err.message)) throw err;
      }
      have.add(`${table}.${column}`);
    }
  }
  return have;
}

// Reprise d'une base d'AURUM (réseau privé), vérifiée à CHAQUE démarrage : tant que Vibz n'est pas
// en ligne, AURUM peut continuer d'accueillir des membres et des publications dans la même base
// (une préversion de Vibz peut aussi l'ouvrir avant la mise en ligne). Quelques requêtes rapides.
// AURUM était un cercle privé : ce que ses membres y ont publié ne devient pas public.
// - leurs comptes deviennent privés, une seule fois par compte (ensuite, chacun choisit) ;
// - les publications des groupes privés et des comptes automatiques restent visibles de leur seul auteur ;
// - hashtags et sons originaux des vidéos venues d'AURUM sont recensés.
// Libellés des sons originaux : « Son original - … » (majuscule, comme les autres titres)
async function tidyLabels(client) {
  await client.execute("UPDATE sounds SET title = 'S' || substr(title, 2) WHERE substr(title, 1, 12) = 'son original'");
  // L'application s'appelle de nouveau AURUM : la mention des comptes de démonstration suit
  await client.execute("UPDATE users SET bio = replace(bio, 'Compte de démonstration de Vibz', 'Compte de démonstration d’AURUM') WHERE is_demo = 1 AND bio LIKE '%démonstration de Vibz%'");
}

async function upgradeFromAurum(client, have) {
  if (!have.has('users.member_number')) return; // base créée par Vibz : rien à reprendre
  // Un compte venu d'AURUM porte un numéro de membre, une entrée réglée ou une demande d'admission
  const legacy = ['member_number', 'paid_at', 'admission_requested_at', 'admission_approved_at', 'invited_by']
    .filter((c) => have.has(`users.${c}`))
    .map((c) => `${c} IS NOT NULL`)
    .join(' OR ');
  await client.execute(`UPDATE users SET private_account = 1, legacy_checked = 1 WHERE legacy_checked = 0 AND (${legacy})`);
  if (have.has('posts.groupe_id')) await client.execute("UPDATE posts SET privacy = 'private' WHERE groupe_id IS NOT NULL AND privacy != 'private'");
  await client.execute("UPDATE posts SET privacy = 'private' WHERE privacy != 'private' AND user_id IN (SELECT id FROM users WHERE is_bot = 1)");
  // Hashtags des publications pas encore recensées (repère : la dernière publication traitée)
  const { extractTags } = require('./tags');
  const mark = await client.execute("SELECT value FROM settings WHERE key = 'vibz:tags-upto'");
  const upto = Number(mark.rows[0]?.value || 0);
  const posts = await client.execute({ sql: 'SELECT id, body FROM posts WHERE id > ? ORDER BY id LIMIT 5000', args: [upto] });
  let last = upto;
  for (const p of posts.rows) {
    for (const tag of extractTags(p.body)) {
      await client.execute({ sql: 'INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES (?, ?)', args: [p.id, tag] });
    }
    last = p.id;
  }
  if (last > upto) {
    await client.execute({ sql: "INSERT INTO settings (key, value) VALUES ('vibz:tags-upto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", args: [String(last)] });
  }
  // Son original des vidéos qui n'en ont pas encore (vidéos publiées par AURUM)
  const vids = await client.execute(
    `SELECT p.id, p.user_id, p.video_id, p.image, p.created_at, v.duration, u.display_name
     FROM posts p JOIN videos v ON v.id = p.video_id JOIN users u ON u.id = p.user_id WHERE p.sound_id IS NULL LIMIT 500`,
  );
  for (const p of vids.rows) {
    const r = await client.execute({
      sql: 'INSERT INTO sounds (title, author_id, post_id, video_id, duration, cover, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      args: [`Son original - ${p.display_name}`, p.user_id, p.id, p.video_id, p.duration, p.image, p.created_at],
    });
    await client.execute({ sql: 'UPDATE posts SET sound_id = ? WHERE id = ? AND sound_id IS NULL', args: [Number(r.lastInsertRowid), p.id] });
  }
}

async function openDatabase({ url, authToken }) {
  const local = url.startsWith('file:');
  if (local) fs.mkdirSync(path.dirname(url.slice(5)), { recursive: true });
  // Base distante : client HTTP pur (aucun module natif) ; fichier local : client complet.
  const { createClient } = local ? require('@libsql/client') : require('@libsql/client/web');
  const client = createClient({ url, authToken: authToken || undefined, intMode: 'number' });
  if (local) {
    await client.execute('PRAGMA journal_mode = WAL');
    await client.execute('PRAGMA busy_timeout = 5000');
  }
  await client.executeMultiple(SCHEMA);
  const have = await migrate(client);
  // Index qui portent sur des colonnes ajoutées par migration : créés après elle
  await client.executeMultiple(`
    CREATE INDEX IF NOT EXISTS idx_posts_video ON posts(id) WHERE video_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_posts_sound ON posts(sound_id, id);
    CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id) WHERE parent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_post ON messages(post_id) WHERE post_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_video ON messages(video_id) WHERE video_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_updated ON messages(updated_at) WHERE updated_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_notifications_comment ON notifications(comment_id) WHERE comment_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_posts_journal ON posts(journal_id) WHERE journal_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_posts_subject ON posts(subject_id, user_id) WHERE subject_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone_hash) WHERE phone_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_media_pending ON media(owner_id, created_at) WHERE pending = 1;
    CREATE INDEX IF NOT EXISTS idx_users_banned ON users(id) WHERE banned_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_presence_seen ON presence(seen_at);
    CREATE INDEX IF NOT EXISTS idx_videos_storage ON videos(storage, complete);
  `);
  await client.executeMultiple(COUNTERS);
  await countAll(client);
  await upgradeFromAurum(client, have);
  await tidyLabels(client);
  // Une base qui a déjà eu un administrateur n'en désigne plus jamais un automatiquement
  await client.execute("INSERT OR IGNORE INTO settings (key, value) SELECT 'vibz:admin-claimed', '1' WHERE EXISTS (SELECT 1 FROM users WHERE is_admin = 1)");
  // Le groupe « Tout le monde » 🗺️ : créé une fois pour toutes (deux démarrages simultanés : un seul)
  await client.execute({
    sql: "INSERT OR IGNORE INTO chat_groups (name, emoji, everyone, created_at) SELECT 'Tout le monde', '🗺️', 1, ? WHERE NOT EXISTS (SELECT 1 FROM chat_groups WHERE everyone = 1)",
    args: [Date.now()],
  });

  const db = wrap(client);
  // Transaction : fn reçoit un objet { get, all, run } lié à la transaction.
  db.transaction = async (fn) => {
    const tx = await client.transaction('write');
    try {
      const result = await fn(wrap(tx));
      await tx.commit();
      return result;
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw err;
    } finally {
      tx.close();
    }
  };
  db.close = () => client.close();
  db.remote = !local;
  // Tables héritées d'AURUM présentes dans cette base (nettoyées à la suppression d'un compte)
  db.legacy = new Set([...have].map((x) => x.split('.')[0]));
  return db;
}

module.exports = { openDatabase };

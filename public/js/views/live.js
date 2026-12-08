// LIVE : liste des directs, studio du créateur et écran du spectateur.
// L'image passe directement du téléphone du créateur à celui de chaque spectateur (WebRTC) ; avec
// Cloudflare Realtime (si le serveur en a les clés), le créateur l'envoie une seule fois à
// Cloudflare, qui la redistribue, et l'image directe reste le secours. La mise en relation et le fil
// du direct (commentaires, cœurs, cadeaux) passent par de simples requêtes répétées, ce qui
// fonctionne sur tous les hébergeurs (Vercel compris). Avec Ably (si le serveur en a la clé), ils
// arrivent aussi instantanément et les requêtes s'espacent.
import { api, enc } from '../api.js';
import { store } from '../store.js';
import { openStream } from '../ably.js';
import { goBack } from '../router.js';
import { h, icon, avatar, short, num, toast, emptyState, spinner, verifiedMark, duration, shareLink, plural, confirmDialog } from '../dom.js';
import { willAsk, askedBefore, noteAsked, askTip, cameraError } from '../camaccess.js';

const coinsLabel = (n) => plural(n, 'pièce', 'pièces');
const viewersLabel = (n) => `${short(n)} ${n > 1 ? 'spectateurs' : 'spectateur'}`;
import { openSheet, closeSheet } from '../components/sheet.js';
import { needLogin, follow } from '../components/actions.js';
import { reportDialog } from '../components/report.js';

// Liaison qui passe par un relais TURN (comptée par le serveur dans la consommation de Cloudflare)
async function viaRelay(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((x) => {
      if (x.type === 'transport' && x.selectedCandidatePairId) pair = stats.get(x.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((x) => x.type === 'candidate-pair' && (x.selected || x.nominated) && x.state === 'succeeded' && (pair = x));
    return Boolean(pair) && [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)].some((c) => c?.candidateType === 'relay');
  } catch {
    return false;
  }
}

// Attente de la collecte des candidats ICE (description complète envoyée en une fois)
function waitIce(pc, ms = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(t);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    pc.addEventListener('icegatheringstatechange', check);
    const t = setTimeout(done, ms);
  });
}

// ---------------------------------------------------------------------------
// Liste des directs
// ---------------------------------------------------------------------------
export async function liveListView(ctx) {
  ctx.title = 'LIVE — AURUM';
  ctx.description = 'Les LIVE en cours sur AURUM.';
  const list = h('div', { class: 'live-grid' }, spinner());
  const go = () => h('a', { href: store.user ? `/live/${enc(store.user.username)}` : '/connexion?suite=/live', class: 'btn btn-primary', onclick: (e) => needLogin('Connecte-toi pour passer en LIVE.') && e.preventDefault() }, icon('broadcast', 'icon-sm'), 'Passer en LIVE');
  const cta = h('div', { class: 'live-cta' }, go());
  const load = async () => {
    try {
      const { lives } = await api.get('/api/live');
      list.replaceChildren(...(lives.length
        ? lives.map((l) => h('a', { href: `/live/${enc(l.host.username)}`, class: 'live-card' },
            h('span', { class: 'live-card-bg' }, avatar(l.host, 'xxl')),
            h('span', { class: 'live-badge' }, 'LIVE'),
            h('span', { class: 'live-card-viewers' }, icon('eye', 'icon-xs'), short(l.viewers)),
            h('span', { class: 'live-card-info' }, h('b', null, l.host.displayName), h('small', null, l.title || 'En direct'))))
        : [emptyState('live', 'Aucun LIVE en ce moment', 'Lance le tien : tes abonnés seront prévenus.', go())]));
      // Sans LIVE, le bouton est dans le message (sous le texte qui l'annonce)
      cta.hidden = !lives.length;
    } catch (err) {
      list.replaceChildren(emptyState('alert', 'LIVE indisponibles', err.message));
    }
  };
  await load();
  const timer = setInterval(load, 15000);
  ctx.onCleanup(() => clearInterval(timer));
  return h('div', { class: 'page live-list' }, h('header', { class: 'page-head' }, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Retour', onclick: () => goBack('/') }, icon('back')), h('h1', null, 'LIVE'), h('span', { class: 'icon-btn' })), cta, list);
}

// ---------------------------------------------------------------------------
// Fil du direct (commentaires, arrivées, cœurs, cadeaux) et animations
// ---------------------------------------------------------------------------
function chatFeed() {
  const list = h('div', { class: 'live-chat', 'aria-live': 'polite' });
  const gifts = h('div', { class: 'live-gifts' });
  const hearts = h('div', { class: 'live-hearts' });
  let likeBuffer = 0;
  const push = (el) => {
    list.append(el);
    while (list.children.length > 60) list.firstChild.remove();
    list.scrollTop = list.scrollHeight;
  };
  const floatHeart = () => {
    const colors = ['#ff2d55', '#ff7a1a', '#ffc83d', '#6c4dff', '#00d1a0', '#3ea6ff'];
    const el = h('span', { class: 'float-heart', style: { '--x': `${Math.round(Math.random() * 40 - 20)}px`, color: colors[Math.floor(Math.random() * colors.length)] } }, icon('heart-fill'));
    hearts.append(el);
    setTimeout(() => el.remove(), 2200);
  };
  const show = (e) => {
    const who = e.user ? h('b', null, e.user.displayName) : h('b', null, 'Quelqu’un');
    if (e.type === 'comment') push(h('div', { class: 'chat-line' }, e.user ? avatar(e.user, 'xs') : null, h('span', null, who, ' ', e.body)));
    else if (e.type === 'join') push(h('div', { class: 'chat-line sys' }, h('span', null, who, ' a rejoint')));
    else if (e.type === 'follow') push(h('div', { class: 'chat-line sys' }, h('span', null, who, ' suit maintenant le créateur')));
    else if (e.type === 'share') push(h('div', { class: 'chat-line sys' }, h('span', null, who, ' a partagé le LIVE')));
    else if (e.type === 'like') {
      likeBuffer += e.count;
      for (let i = 0; i < Math.min(6, e.count); i++) setTimeout(floatHeart, i * 140);
    } else if (e.type === 'gift' && e.gift) {
      push(h('div', { class: 'chat-line is-gift' }, h('span', null, who, ` a envoyé ${e.gift.name}${e.count > 1 ? ` ×${e.count}` : ''} `, e.gift.emoji)));
      const card = h('div', { class: 'gift-pop' }, e.user ? avatar(e.user, 'sm') : null, h('span', null, h('b', null, e.user?.displayName || ''), h('small', null, `a envoyé ${e.gift.name}`)), h('span', { class: 'gift-pop-emoji' }, e.gift.emoji), e.count > 1 ? h('span', { class: 'gift-pop-count' }, `×${e.count}`) : null);
      gifts.append(card);
      setTimeout(() => card.remove(), 3600);
    }
  };
  return { list, gifts, hearts, show, floatHeart, takeLikes: () => { const n = likeBuffer; likeBuffer = 0; return n; } };
}

// Feuille des cadeaux : catalogue, solde, envoi
function giftSheet(liveId, onSent, back) {
  const balance = h('b', null, '…');
  const unit = h('span', null, 'pièces');
  const grid = h('div', { class: 'gift-grid' }, spinner());
  let coins = 0;
  const paintBalance = () => {
    balance.textContent = num(coins);
    unit.textContent = coins > 1 ? 'pièces' : 'pièce';
    for (const b of grid.querySelectorAll('.gift')) b.classList.toggle('too-much', Number(b.dataset.coins) > coins);
  };
  api.get('/api/wallet').then((w) => {
    coins = w.coins;
    grid.replaceChildren(...w.gifts.map((g) => h('button', { type: 'button', class: 'gift', dataset: { coins: g.coins }, 'aria-label': `${g.name}, ${coinsLabel(g.coins)}`, onclick: async (e) => {
      const btn = e.currentTarget;
      if (g.coins > coins) return toast(`Il te faut ${coinsLabel(g.coins)} pour offrir ${g.name} : ${store.config?.inviteReward ? 'recharge ton portefeuille ou invite un ami' : 'recharge ton portefeuille'}.`, 'error');
      btn.disabled = true;
      try {
        const r = await api.post(`/api/live/${liveId}/gift`, { gift: g.id, count: 1 });
        coins = r.coins;
        paintBalance();
        if (store.user) store.user.coins = r.coins;
        onSent?.(g);
      } catch (err) {
        toast(err.code === 'NO_COINS' ? 'Pas assez de pièces : recharge ton portefeuille.' : err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    } }, h('span', { class: 'gift-emoji' }, g.emoji), h('b', null, g.name), h('small', null, icon('coin', 'icon-xs'), num(g.coins)))));
    paintBalance();
  }).catch((err) => grid.replaceChildren(emptyState('alert', 'Cadeaux indisponibles', err.message)));
  openSheet({ title: 'Cadeaux', body: h('div', { class: 'gifts' }, h('div', { class: 'gift-balance' }, icon('coin'), balance, unit, h('a', { href: `/portefeuille?suite=${enc(back)}`, class: 'btn btn-primary btn-sm', onclick: () => closeSheet() }, 'Recharger')), grid) });
}

// ---------------------------------------------------------------------------
// Écran d'un direct
// ---------------------------------------------------------------------------
export async function liveRoomView(ctx) {
  const username = ctx.params.username;
  const mine = store.user && store.user.username.toLowerCase() === username.toLowerCase();
  document.documentElement.classList.add('feed-mode');
  ctx.onCleanup(() => document.documentElement.classList.remove('feed-mode'));
  if (mine) return hostView(ctx);
  return viewerView(ctx, username);
}

function topBar(host, viewersEl, extra = []) {
  return h('header', { class: 'live-top' },
    h('a', { href: `/@${enc(host.username)}`, class: 'live-host' }, avatar(host, 'sm'), h('span', null, h('b', null, host.displayName, host.verified ? verifiedMark() : null), viewersEl)),
    ...extra);
}

async function viewerView(ctx, username) {
  let data;
  try {
    data = await api.get(`/api/live/user/${enc(username)}`);
  } catch (err) {
    ctx.title = 'LIVE — AURUM';
    const closeX = h('button', { type: 'button', class: 'icon-btn live-close live-ended-close', 'aria-label': 'Fermer', onclick: () => goBack('/live') }, icon('x'));
    const body = err.code === 'USER_NOT_FOUND'
      ? emptyState('user', 'Ce compte est introuvable', 'Le lien est peut-être incomplet, ou le compte a été supprimé.')
      : err.code === 'NOT_LIVE'
        ? emptyState('live', `@${username} n’est pas en LIVE`, 'Abonne-toi pour être prévenu de son prochain LIVE.', h('a', { href: `/@${enc(username)}`, class: 'btn btn-primary' }, 'Voir le profil'))
        : emptyState('live', 'LIVE indisponible', err.message);
    return h('div', { class: 'live-room ended' }, closeX, h('div', { class: 'live-ended' }, body, h('a', { href: '/live', class: 'link-btn' }, 'Autres LIVE')));
  }
  const live = data.live;
  ctx.title = `${live.host.displayName} en LIVE — AURUM`;
  const video = h('video', { class: 'live-video', autoplay: true, playsinline: true, 'webkit-playsinline': '' });
  video.playsInline = true;
  // Le son du LIVE remplace l'épisode de podcast en cours
  video.addEventListener('playing', () => !video.muted && document.dispatchEvent(new CustomEvent('vibz:sound')));
  const status = h('div', { class: 'live-status' }, spinner(), h('span', null, 'Connexion au LIVE…'));
  // Compteur affiché après sa propre arrivée (sinon « 0 spectateur » pendant la connexion)
  const viewersEl = h('small', null, live.viewers ? viewersLabel(live.viewers) : '');
  const chat = chatFeed();
  const unmute = h('button', { type: 'button', class: 'feed-unmute', hidden: true, onclick: () => { video.muted = false; unmute.hidden = true; video.play().catch(() => {}); } }, icon('mute', 'icon-sm'), 'Activer le son');
  let following = live.following;
  const followBtn = h('button', { type: 'button', class: 'btn btn-primary btn-sm live-follow', hidden: following });
  followBtn.textContent = 'Suivre';
  followBtn.addEventListener('click', async () => {
    const u = await follow(live.host.username, true);
    if (!u) return;
    following = true;
    followBtn.hidden = true;
    api.post(`/api/live/${live.id}/event`, { type: 'follow' }).catch(() => {});
  });
  const close = h('button', { type: 'button', class: 'icon-btn live-close', 'aria-label': 'Quitter le LIVE', onclick: () => goBack('/live') }, icon('x'));
  const more = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Signaler ce LIVE', onclick: () => !needLogin('Connecte-toi pour signaler.') && reportDialog('live', live.id, 'Signaler ce LIVE') }, icon('flag'));
  const input = h('input', { class: 'live-input', type: 'text', maxlength: 150, placeholder: store.user ? 'Commenter…' : 'Connecte-toi pour commenter', 'aria-label': 'Commenter le LIVE', enterkeyhint: 'send' });
  const form = h('form', { class: 'live-form', onsubmit: async (e) => {
    e.preventDefault();
    if (needLogin('Connecte-toi pour commenter.')) return;
    const body = input.value.trim();
    if (!body) return;
    input.value = '';
    try {
      await api.post(`/api/live/${live.id}/comment`, { body });
      pollNow();
    } catch (err) {
      // Refusé : le texte revient dans le champ, pour être corrigé
      if (!input.value) input.value = body;
      toast(err.message, 'error');
    }
  } }, input);
  input.addEventListener('focus', () => needLogin('Connecte-toi pour commenter.') && input.blur());
  let pendingLikes = 0;
  let likeTimer = 0;
  const sentLikes = []; // envois d'un visiteur (sans compte) : ses cœurs sont déjà affichés
  // Cœurs regroupés : un envoi au plus toutes les 1,2 s
  const sendLikes = () => {
    likeTimer = 0;
    const likes = pendingLikes;
    pendingLikes = 0;
    if (!likes || destroyed || ended) return;
    if (!store.user) sentLikes.push(likes);
    api.post(`/api/live/${live.id}/like`, { count: likes }).catch(() => {});
  };
  const heartBtn = h('button', { type: 'button', class: 'live-act', 'aria-label': 'Envoyer des cœurs', onclick: () => {
    pendingLikes++;
    chat.floatHeart();
    if (!likeTimer) likeTimer = setTimeout(sendLikes, 1200);
  } }, icon('heart-fill'));
  const giftBtn = h('button', { type: 'button', class: 'live-act', 'aria-label': 'Cadeaux', onclick: () => !needLogin('Connecte-toi pour offrir des cadeaux.') && giftSheet(live.id, () => pollNow(), `/live/${live.host.username}`) }, icon('gift'));
  const shareBtn = h('button', { type: 'button', class: 'live-act', 'aria-label': 'Partager', onclick: async () => { await shareLink(`${live.host.displayName} est en LIVE sur AURUM`, `/live/${enc(live.host.username)}`); if (store.user) api.post(`/api/live/${live.id}/event`, { type: 'share' }).catch(() => {}); } }, icon('shareFill'));
  const root = h('div', { class: 'live-room' },
    video, status, unmute, chat.gifts, chat.hearts,
    topBar(live.host, viewersEl, [followBtn, h('span', { class: 'grow' }), h('span', { class: 'live-badge' }, 'LIVE'), more, close]),
    h('footer', { class: 'live-bottom' }, h('div', { class: 'live-title' }, live.title || ''), chat.list, h('div', { class: 'live-bar' }, form, giftBtn, shareBtn, heartBtn)));

  // Connexion WebRTC (refaite automatiquement en cas de coupure)
  let peer = null;
  let pc = null;
  let after = 0;
  let ended = false;
  let destroyed = false;
  let awaitingAnswer = false;
  let retryTimer = 0;
  let pollTimer = 0;
  let offerId = 0; // offre en cours (une réponse arrivée en retard pour une offre plus ancienne est ignorée)
  let rt = null; // connexion Ably du LIVE
  let rtUp = false;
  let endShown = false;
  let viaSfu = false; // image reçue par la diffusion Cloudflare
  let noSfu = false; // diffusion refusée sur ce téléphone : image directe du créateur
  let relayed = false; // image directe passée par le relais Cloudflare
  let relayCheck = 0;
  let lastResync = 0;

  // Fil du direct, par la relecture ou par Ably : chaque évènement une seule fois
  const shown = new Set();
  function take(e) {
    if (!e?.id || shown.has(e.id)) return;
    shown.add(e.id);
    if (shown.size > 600) shown.delete(shown.values().next().value);
    after = Math.max(after, e.id);
    if (e.type === 'end') return showEnded();
    // Ses propres cœurs sont déjà affichés (avec un compte : par l'identifiant ; sans : par l'envoi)
    if (e.type === 'like' && e.user && e.user.id === store.user?.id) return;
    if (e.type === 'like' && !e.user && !store.user) {
      const i = sentLikes.indexOf(e.count);
      if (i >= 0) {
        sentLikes.splice(i, 1);
        return;
      }
    }
    chat.show(e);
  }

  async function applyAnswer(d) {
    if (!d?.sdp || !d.offer || d.offer !== offerId || !pc || pc.signalingState !== 'have-local-offer') return;
    awaitingAnswer = false;
    clearTimeout(retryTimer);
    await pc.setRemoteDescription({ type: 'answer', sdp: d.sdp }).catch(() => {});
  }

  // Ably : fil du direct et réponse du créateur instantanés (refusé : relecture comme avant)
  function listen() {
    if (rt || destroyed || ended || !peer || !store.config?.push) return;
    rt = openStream(`/api/live/${live.id}/realtime?peer=${peer}`, {
      onEvent: (name, data) => {
        if (destroyed || ended) return;
        if (name === 'event') take(data);
        else if (name === 'answer') applyAnswer(data);
      },
      onState: (up) => {
        rtUp = up;
        if (up) pollNow();
      },
    });
  }

  async function connect() {
    if (destroyed || ended) return;
    clearTimeout(retryTimer);
    pc?.close();
    pc = null;
    awaitingAnswer = false;
    try {
      const j = await api.post(`/api/live/${live.id}/join`, { ...(peer ? { peer } : {}), ...(noSfu ? { p2p: 1 } : {}) });
      peer = j.peer;
      if (j.noSfu) noSfu = true;
      if (!after) for (const e of j.recent) take(e);
      listen();
      if (destroyed || ended) return;
      const conn = new RTCPeerConnection({ iceServers: j.iceServers });
      pc = conn;
      viaSfu = Boolean(j.sfu);
      relayed = false;
      relayCheck = 0;
      // Image et son réunis dans un même flux (la diffusion peut les envoyer séparément)
      const remote = new MediaStream();
      conn.ontrack = (e) => {
        if (pc !== conn) return;
        remote.addTrack(e.track);
        if (video.srcObject !== remote) video.srcObject = remote;
        video.play().catch(() => {
          video.muted = true;
          unmute.hidden = false;
          video.play().catch(() => {});
        });
      };
      conn.onconnectionstatechange = () => {
        if (pc !== conn) return;
        const s = conn.connectionState;
        if (s === 'connected') status.hidden = true;
        if (s === 'failed') {
          status.hidden = false;
          status.replaceChildren(spinner(), h('span', null, 'Reconnexion…'));
          retryTimer = setTimeout(connect, 2000);
        }
        if (s === 'disconnected') {
          status.hidden = false;
          status.replaceChildren(spinner(), h('span', null, 'Reconnexion…'));
          retryTimer = setTimeout(() => pc === conn && conn.connectionState !== 'connected' && connect(), 6000);
        }
      };
      if (j.sfu) {
        // Diffusion Cloudflare : ce téléphone répond à l'offre de Cloudflare, l'image arrive aussitôt
        await conn.setRemoteDescription({ type: 'offer', sdp: j.sfu.sdp });
        await conn.setLocalDescription(await conn.createAnswer());
        await waitIce(conn, 1000);
        if (pc !== conn) return;
        try {
          await api.post(`/api/live/${live.id}/sfu/answer`, { peer, sdp: conn.localDescription.sdp });
        } catch (err) {
          if (err.code === 'LIVE_ENDED') throw err;
          noSfu = true; // refusée : image directe du créateur
          retryTimer = setTimeout(connect, 300);
          return;
        }
        // Toujours pas d'image au bout de 10 s (réseau qui bloque Cloudflare) : image directe
        retryTimer = setTimeout(() => {
          if (pc !== conn || conn.connectionState === 'connected') return;
          noSfu = true;
          connect();
        }, 10000);
        return;
      }
      conn.addTransceiver('video', { direction: 'recvonly' });
      conn.addTransceiver('audio', { direction: 'recvonly' });
      await conn.setLocalDescription(await conn.createOffer());
      await waitIce(conn);
      if (pc !== conn) return;
      const sent = await api.post(`/api/live/${live.id}/offer`, { peer, sdp: conn.localDescription.sdp });
      offerId = sent?.id || 0;
      awaitingAnswer = true;
      // Pas de réponse au bout de 15 s : nouvelle tentative
      retryTimer = setTimeout(() => awaitingAnswer && connect(), 15000);
    } catch (err) {
      if (err.code === 'LIVE_FULL' || err.code === 'LIVE_ENDED') {
        // (complet au retour de la diffusion vers l'image directe : nouvel essai à la relecture suivante)
        status.hidden = false;
        status.replaceChildren(h('span', null, err.message));
        if (err.code === 'LIVE_ENDED') showEnded();
        return;
      }
      retryTimer = setTimeout(connect, 4000);
    }
  }
  function showEnded() {
    ended = true;
    if (endShown) return;
    endShown = true;
    rt?.close();
    pc?.close();
    status.hidden = true;
    unmute.hidden = true;
    root.classList.add('ended');
    closeSheet(); // les cadeaux (ou le partage) ouverts n'ont plus lieu d'être
    root.append(h('div', { class: 'live-ended' }, h('h2', null, 'Le LIVE est terminé'), avatar(live.host, 'xl'), h('b', null, live.host.displayName), !following ? h('button', { type: 'button', class: 'btn btn-primary', onclick: () => followBtn.click() }, 'Suivre') : null, h('a', { href: `/@${enc(live.host.username)}`, class: 'btn btn-ghost' }, 'Voir le profil'), h('a', { href: '/live', class: 'link-btn' }, 'Autres LIVE')));
  }
  // Signe de vie, réponse du créateur, fil du direct, nombre de spectateurs : toutes les 1,3 s
  // (4 s en arrière-plan) ; toutes les 5 s quand Ably envoie le reste. Une seule relecture à la fois.
  let inflight = false;
  async function poll() {
    if (destroyed || ended || inflight) return;
    inflight = true;
    clearTimeout(pollTimer);
    try {
      // Image directe : passe-t-elle par le relais Cloudflare ? (vérifié toutes les 10 s)
      if (pc && !viaSfu && pc.connectionState === 'connected' && Date.now() - relayCheck > 10000) {
        relayCheck = Date.now();
        relayed = await viaRelay(pc);
      }
      const d = await api.get(`/api/live/${live.id}/poll?peer=${peer || ''}&after=${after}${relayed && !viaSfu ? '&relay=1' : ''}`);
      // Diffusion changée (le créateur s'y est relié, ou l'a quittée) : reconnexion, 20 s au plus souvent
      if (d.resync && !(d.resync === 'sfu' && noSfu) && Date.now() - lastResync > 20000) {
        lastResync = Date.now();
        connect();
      }
      if (d.answer && pc && pc.signalingState === 'have-local-offer') {
        awaitingAnswer = false;
        clearTimeout(retryTimer);
        await pc.setRemoteDescription({ type: 'answer', sdp: d.answer });
      }
      for (const e of d.events) take(e);
      viewersEl.textContent = viewersLabel(d.viewers);
      if (d.ended) showEnded();
    } catch {
      /* nouvel essai au prochain tour */
    } finally {
      inflight = false;
    }
    if (destroyed || ended) return;
    pollTimer = setTimeout(poll, rtUp ? 5000 : document.hidden ? 4000 : 1300);
  }
  const pollNow = () => {
    clearTimeout(pollTimer);
    poll();
  };
  connect().then(poll);
  const leave = () => {
    if (!peer) return;
    const body = JSON.stringify({ peer });
    if (navigator.sendBeacon?.(`/api/live/${live.id}/leave`, new Blob([body], { type: 'application/json' }))) return;
    fetch(`/api/live/${live.id}/leave`, { method: 'POST', headers: { 'x-vibz': '1', 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
  };
  addEventListener('pagehide', leave);
  // Arrière-plan : LIVE muet (pas de lecteur sur l'écran verrouillé de l'iPhone) ; au retour, le son
  // revient s'il était activé, sinon « Activer le son »
  let hadSound = false;
  const onVisibility = () => {
    if (document.hidden) {
      hadSound = hadSound || !video.muted;
      video.muted = true;
    } else if (hadSound && !ended) {
      hadSound = false;
      video.muted = false;
      video.play().catch(() => {
        video.muted = true;
        unmute.hidden = false;
        video.play().catch(() => {});
      });
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  ctx.onCleanup(() => {
    destroyed = true;
    clearTimeout(retryTimer);
    clearTimeout(pollTimer);
    clearTimeout(likeTimer);
    rt?.close();
    removeEventListener('pagehide', leave);
    document.removeEventListener('visibilitychange', onVisibility);
    leave();
    pc?.close();
    video.srcObject = null;
  });
  return root;
}

// ---------------------------------------------------------------------------
// Studio du créateur
// ---------------------------------------------------------------------------
async function hostView(ctx) {
  ctx.title = 'Passer en LIVE — AURUM';
  const me = store.user;
  const video = h('video', { class: 'live-video mirror', autoplay: true, muted: true, playsinline: true });
  video.muted = true;
  video.playsInline = true;
  let stream = null;
  let facing = 'user';
  const status = h('div', { class: 'live-status' }, spinner(), h('span', null, 'Ouverture de la caméra…'));
  async function openCamera() {
    stream?.getTracks().forEach((t) => t.stop());
    const asking = willAsk(); // la question va-t-elle être posée ? (sans l'attendre)
    const t0 = performance.now();
    try {
      // Format demandé « à l'horizontale » : téléphone tenu droit, l'image arrive en portrait et entière
      // (demandée en portrait, Safari sur iPhone n'en gardait que le centre, beaucoup trop zoomé)
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: { echoCancellation: true, noiseSuppression: true } });
      const took = performance.now() - t0;
      // Micro coupé : il le reste avec la nouvelle caméra (sinon les spectateurs entendraient tout)
      stream.getAudioTracks().forEach((t) => (t.enabled = micOn));
      video.srcObject = stream;
      video.classList.toggle('mirror', facing === 'user');
      status.hidden = true;
      // Connexions déjà ouvertes (spectateurs et diffusion) : la nouvelle caméra remplace l'ancienne
      for (const pc of [...peers.values(), pcSfu].filter(Boolean)) {
        for (const sender of pc.getSenders()) {
          const track = stream.getTracks().find((t) => t.kind === sender.track?.kind);
          if (track) sender.replaceTrack(track).catch(() => {});
        }
      }
      // Le téléphone a reposé la question : on montre où la régler une fois pour toutes
      if (noteAsked(await askedBefore(asking), took) && setup.isConnected && !setup.querySelector('.cam-tip')) setup.prepend(askTip());
      return true;
    } catch (err) {
      stream = null; // pas de LIVE avec une caméra arrêtée : « Passer en LIVE » la rouvrira
      status.hidden = false;
      const why = cameraError(err);
      const retry = why.denied || why.busy ? h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => (why.denied ? location.reload() : openCamera()) }, 'Réessayer') : null;
      status.replaceChildren(icon('videoOff'), h('b', null, why.title), h('span', null, why.text || 'Caméra introuvable sur cet appareil.'), retry || '');
      toast(why.denied ? 'Accès à la caméra refusé' : why.busy ? 'Caméra occupée' : 'Caméra introuvable', 'error');
      return false;
    }
  }
  const peers = new Map();
  let live = null;
  let iceServers = [];
  // Diffusion Cloudflare : l'image part une seule fois vers Cloudflare, qui la redistribue
  let sfuCfg = null; // proposée par le serveur au lancement ({ maxBitrate })
  let pcSfu = null;
  let sfuOn = false; // liaison établie (annoncée au serveur à chaque signe de vie)
  let sfuGaveUp = false; // essais épuisés : les spectateurs repassent en image directe
  let sfuTries = 0;
  let sfuTimer = 0;
  let hiddenAt = 0;
  let after = 0;
  let pollTimer = 0;
  let clockTimer = 0;
  let destroyed = false;
  let rt = null; // connexion Ably du LIVE (offres des spectateurs, fil du direct)
  let rtUp = false;
  const chat = chatFeed();
  const viewersEl = h('small', { hidden: true }, '');
  const statsEl = h('span', { class: 'live-stats' });
  const clock = h('span', { class: 'live-clock' }, '0:00');
  const title = h('input', { class: 'input live-title-input', maxlength: 80, placeholder: 'Ajoute un titre à ton LIVE' });
  const flip = h('button', { type: 'button', class: 'live-tool', 'aria-label': 'Retourner la caméra', onclick: () => { facing = facing === 'user' ? 'environment' : 'user'; openCamera(); } }, icon('flip'), h('small', null, 'Retourner'));
  let micOn = true;
  const mic = h('button', { type: 'button', class: 'live-tool', 'aria-label': 'Micro', onclick: () => { micOn = !micOn; stream?.getAudioTracks().forEach((t) => (t.enabled = micOn)); mic.replaceChildren(icon(micOn ? 'mic' : 'micOff'), h('small', null, micOn ? 'Micro' : 'Muet')); } }, icon('mic'), h('small', null, 'Micro'));
  const startBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg live-go' }, 'Passer en LIVE');
  const endBtn = h('button', { type: 'button', class: 'btn btn-danger btn-sm', hidden: true }, 'Terminer');
  // Pendant le LIVE, quitter l'écran termine le direct : on le demande d'abord
  const leaveRoom = () => goBack('/live');
  const close = h('button', { type: 'button', class: 'icon-btn live-close', 'aria-label': 'Fermer', onclick: async () => {
    if (live && !(await confirmDialog('Terminer le LIVE ?', 'Quitter cet écran termine le direct pour tous tes spectateurs.', 'Terminer'))) return;
    if (live) await finish({ silent: true });
    leaveRoom();
  } }, icon('x'));
  const setup = h('div', { class: 'live-setup' }, h('div', { class: 'live-setup-who' }, avatar(me, 'md'), h('b', null, me.displayName)), title, h('p', { class: 'muted small' }, store.config?.liveSfu ? 'Tes abonnés seront prévenus dès que tu passes en LIVE.' : 'Tes abonnés seront prévenus dès que tu passes en LIVE. Les spectateurs reçoivent l’image directement depuis ton appareil.'), startBtn);
  const hostTop = h('header', { class: 'live-top' }, h('span', { class: 'live-host' }, avatar(me, 'sm'), h('span', null, h('b', null, me.displayName), viewersEl)), h('span', { class: 'grow' }), h('span', { class: 'live-badge', hidden: true }, 'LIVE'), clock, endBtn, close);
  clock.hidden = true;
  const root = h('div', { class: 'live-room host' }, video, status, chat.gifts, chat.hearts, hostTop,
    h('div', { class: 'live-tools' }, flip, mic),
    h('footer', { class: 'live-bottom' }, chat.list, statsEl),
    setup);

  // Envoi de l'image à la diffusion Cloudflare (débit plafonné : consommation estimée par le serveur).
  // Coupure : nouvel essai, 4 au plus. Pendant ce temps, les spectateurs de la diffusion gardent leur
  // session (image figée quelques secondes, puis nouvelle session) ; essais épuisés : ils repassent
  // tous en image directe, dans la limite des places du téléphone.
  async function publishSfu() {
    clearTimeout(sfuTimer);
    if (!live || !sfuCfg || destroyed || !stream) return;
    const id = live.id;
    pcSfu?.close();
    sfuOn = false;
    sfuGaveUp = false;
    const conn = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    pcSfu = conn;
    conn.onconnectionstatechange = () => {
      if (pcSfu !== conn) return;
      const st = conn.connectionState;
      if (st === 'connected') {
        clearTimeout(sfuTimer);
        sfuOn = true;
        sfuTries = 0;
        pollSoon();
      } else if (st === 'failed') {
        sfuOn = false;
        retrySfu();
      } else if (st === 'disconnected') {
        clearTimeout(sfuTimer);
        sfuTimer = setTimeout(() => {
          if (pcSfu !== conn || conn.connectionState === 'connected') return;
          sfuOn = false;
          retrySfu();
        }, 5000);
      }
    };
    try {
      const sent = stream.getTracks().map((t) => ({
        kind: t.kind,
        tr: conn.addTransceiver(t, { direction: 'sendonly', streams: [stream], ...(t.kind === 'video' ? { sendEncodings: [{ maxBitrate: sfuCfg.maxBitrate }] } : {}) }),
      }));
      await conn.setLocalDescription(await conn.createOffer());
      await waitIce(conn, 1000);
      const r = await api.post(`/api/live/${id}/sfu`, { sdp: conn.localDescription.sdp, tracks: sent.map((x) => ({ mid: x.tr.mid, kind: x.kind })) });
      if (pcSfu !== conn) return;
      await conn.setRemoteDescription({ type: 'answer', sdp: r.sdp });
      // Toujours pas relié au bout de 10 s : nouvel essai
      clearTimeout(sfuTimer);
      sfuTimer = setTimeout(() => {
        if (pcSfu !== conn || conn.connectionState === 'connected') return;
        sfuOn = false;
        retrySfu();
      }, 10000);
    } catch (err) {
      if (pcSfu !== conn) return;
      conn.close();
      pcSfu = null;
      if (err.code !== 'LIVE_ENDED') retrySfu();
    }
  }
  function retrySfu() {
    clearTimeout(sfuTimer);
    if (!live || destroyed) return;
    sfuTries++;
    if (sfuTries > 4) {
      // Essais épuisés : les spectateurs repassent en image directe ; nouvel essai chaque minute
      // (ils reviennent à la diffusion dès qu'elle répond de nouveau)
      sfuGaveUp = true;
      pollSoon();
      sfuTimer = setTimeout(publishSfu, 60000);
      return;
    }
    sfuTimer = setTimeout(publishSfu, [1000, 3000, 6000, 10000][sfuTries - 1]);
  }
  function stopSfu() {
    clearTimeout(sfuTimer);
    pcSfu?.close();
    pcSfu = null;
    sfuOn = false;
  }

  async function answer(offer) {
    try {
      const pc = new RTCPeerConnection({ iceServers });
      peers.get(offer.peer)?.close();
      peers.set(offer.peer, pc);
      for (const t of stream.getTracks()) pc.addTrack(t, stream);
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) {
          pc.close();
          if (peers.get(offer.peer) === pc) peers.delete(offer.peer);
        }
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await waitIce(pc);
      await api.post(`/api/live/${live.id}/answer`, { peer: offer.peer, offer: offer.id || undefined, sdp: pc.localDescription.sdp });
    } catch (err) {
      console.warn('LIVE : connexion d’un spectateur impossible', err);
    }
  }
  // Une offre arrive par Ably et par la relecture : une seule réponse par offre
  const answered = new Set();
  function takeOffer(o) {
    if (!o?.sdp || !o.peer || !stream) return;
    if (o.id) {
      if (answered.has(o.id)) return;
      answered.add(o.id);
      if (answered.size > 500) answered.delete(answered.values().next().value);
    }
    answer(o);
  }
  const shown = new Set();
  function take(e) {
    if (!e?.id || shown.has(e.id)) return;
    shown.add(e.id);
    if (shown.size > 600) shown.delete(shown.values().next().value);
    after = Math.max(after, e.id);
    chat.show(e);
  }
  const dropPeer = (p) => {
    peers.get(p)?.close();
    peers.delete(p);
  };
  // Ably : offres des spectateurs, départs et fil du direct instantanés
  function listen() {
    if (rt || !live || !store.config?.push) return;
    const id = live.id;
    rt = openStream(`/api/live/${id}/realtime`, {
      onEvent: (name, data) => {
        if (destroyed || live?.id !== id) return;
        if (name === 'offer') takeOffer(data);
        else if (name === 'gone' && data?.peer) dropPeer(data.peer);
        else if (name === 'event') take(data);
      },
      onState: (up) => (rtUp = up),
    });
  }
  // Signe de vie, offres, départs, fil, compteurs : chaque seconde ; toutes les 3 s avec Ably.
  // « sfu » : la liaison à la diffusion Cloudflare est établie (1) ou abandonnée (0) ; rien pendant
  // une reconnexion (le serveur garde la session que suivent les spectateurs).
  let polling = false;
  async function poll() {
    if (destroyed || !live || polling) return;
    polling = true;
    clearTimeout(pollTimer);
    try {
      const sfu = !sfuCfg ? '' : sfuOn ? '&sfu=1' : sfuGaveUp ? '&sfu=0' : '';
      const d = await api.get(`/api/live/${live.id}/host?after=${after}${sfu}`);
      for (const o of d.offers) takeOffer(o);
      for (const p of d.gone) dropPeer(p);
      for (const e of d.events) take(e);
      viewersEl.textContent = viewersLabel(d.viewers);
      statsEl.replaceChildren(h('span', null, icon('heart-fill', 'icon-xs'), short(d.likes)), h('span', null, icon('diamond', 'icon-xs'), short(d.diamonds)));
    } catch (err) {
      if (err.code === 'LIVE_ENDED') {
        polling = false;
        return finish();
      }
    } finally {
      polling = false;
    }
    if (destroyed || !live) return;
    pollTimer = setTimeout(poll, rtUp ? 3000 : 1000);
  }
  // Liaison à la diffusion établie : annoncée tout de suite (les spectateurs en profitent aussitôt)
  const pollSoon = () => {
    if (!polling && live) poll();
  };
  startBtn.addEventListener('click', async () => {
    if (!stream && !(await openCamera())) return;
    startBtn.disabled = true;
    try {
      const r = await api.post('/api/live', { title: title.value.trim() });
      live = r.live;
      iceServers = r.iceServers;
      sfuCfg = r.sfu || null;
      setup.remove();
      endBtn.hidden = false;
      hostTop.querySelector('.live-badge').hidden = false;
      clock.hidden = false;
      viewersEl.hidden = false;
      viewersEl.textContent = viewersLabel(0);
      const t0 = Date.now();
      clockTimer = setInterval(() => (clock.textContent = duration((Date.now() - t0) / 1000)), 1000);
      toast('Tu es en LIVE !');
      listen();
      poll();
      publishSfu();
    } catch (err) {
      startBtn.disabled = false;
      toast(err.message, 'error');
    }
  });
  async function finish({ silent = false } = {}) {
    clearTimeout(pollTimer);
    clearInterval(clockTimer);
    stopSfu();
    rt?.close();
    rt = null;
    for (const pc of peers.values()) pc.close();
    peers.clear();
    let summary = null;
    if (live) summary = (await api.post(`/api/live/${live.id}/end`).catch(() => null))?.summary;
    live = null;
    stream?.getTracks().forEach((t) => t.stop());
    if (silent) return;
    root.classList.add('ended');
    root.append(h('div', { class: 'live-ended' }, h('h2', null, 'LIVE terminé'),
      summary ? h('div', { class: 'kpis small' },
        h('div', { class: 'kpi' }, h('small', null, 'Durée'), h('b', null, duration(summary.duration / 1000))),
        h('div', { class: 'kpi' }, h('small', null, 'Spectateurs'), h('b', null, short(summary.viewersTotal)), h('span', null, `max ${short(summary.peakViewers)} à la fois`)),
        h('div', { class: 'kpi' }, h('small', null, 'Cœurs'), h('b', null, short(summary.likes))),
        h('div', { class: 'kpi' }, h('small', null, 'Diamants'), h('b', null, short(summary.diamonds))),
        h('div', { class: 'kpi' }, h('small', null, 'Nouveaux abonnés'), h('b', null, short(summary.newFollowers)))) : null,
      h('a', { href: '/studio', class: 'btn btn-ghost' }, 'Studio créateur'), h('a', { href: '/', class: 'btn btn-primary' }, 'Retour à l’accueil')));
  }
  endBtn.addEventListener('click', async () => {
    if (await confirmDialog('Terminer le LIVE ?', 'Tes spectateurs verront la fin du direct.', 'Terminer')) finish();
  });
  const endOnLeave = () => live && fetch(`/api/live/${live.id}/end`, { method: 'POST', headers: { 'x-vibz': '1' }, keepalive: true }).catch(() => {});
  addEventListener('pagehide', endOnLeave);
  // Retour après plus de 25 s en arrière-plan (caméra arrêtée par le téléphone) : Cloudflare a
  // oublié les pistes restées sans image, la diffusion est donc relancée
  const onVisibility = () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (live && sfuCfg && hiddenAt && Date.now() - hiddenAt > 25000) {
      sfuTries = 0;
      publishSfu();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  ctx.onCleanup(() => {
    destroyed = true;
    removeEventListener('pagehide', endOnLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    if (live) endOnLeave();
    clearTimeout(pollTimer);
    clearInterval(clockTimer);
    stopSfu();
    rt?.close();
    for (const pc of peers.values()) pc.close();
    stream?.getTracks().forEach((t) => t.stop());
  });
  openCamera();
  // Déjà en LIVE sur un autre appareil : on le dit avant de proposer d'en lancer un ici
  api.get(`/api/live/user/${enc(me.username)}`).then(() => {
    if (destroyed || live) return;
    startBtn.textContent = 'Reprendre le LIVE ici';
    setup.querySelector('.muted')?.replaceWith(h('p', { class: 'live-elsewhere' }, icon('info', 'icon-sm'), 'Tu es déjà en LIVE sur un autre appareil. Le reprendre ici le terminera là-bas.'));
  }).catch(() => {});
  return root;
}

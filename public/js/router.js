// Navigation côté client (History API).
let renderFn = () => {};

export function setRenderer(fn) {
  renderFn = fn;
}

export function navigate(to, { replace = false } = {}) {
  const url = new URL(to, location.origin);
  const target = url.pathname + url.search + url.hash;
  // Une fenêtre vient d'être fermée et son entrée d'historique est en cours de retrait : la
  // navigation part juste après (sinon le retour en cours l'annulerait)
  if (rewinding) {
    queued = { to: target, replace };
    return;
  }
  if (target === location.pathname + location.search + location.hash && !replace) {
    closeLayers(); // leur entrée d'historique part avec elles
    renderFn({ same: true });
    return;
  }
  // Fenêtre ouverte (commentaires, menu…) : son entrée d'historique devient la nouvelle page, le
  // bouton retour ramène ensuite directement à l'écran d'avant
  if (guarded) {
    guarded = false;
    replace = true;
  }
  if (replace) history.replaceState(null, '', target);
  else history.pushState(null, '', target);
  renderFn({});
}

// Bouton « Retour » d'un écran : page précédente, ou l'écran donné si l'application a été ouverte ici
export function goBack(fallback = '/') {
  if (rewinding) {
    queued = { back: fallback };
    return;
  }
  // Fenêtre fermée à l'instant (ex. « Abandonner ? ») : son entrée part avec, d'un seul retour
  if (guarded && !layers.length) {
    guarded = false;
    if (history.length > 2) history.go(-2);
    else navigate(fallback, { replace: true });
    return;
  }
  if (history.length > 1) history.back();
  else navigate(fallback);
}

// Adresse changée sur place (filtre, onglet) : pas de nouveau rendu, mais l'application en tient
// compte pour retrouver la position au retour
export function replaceUrl(to) {
  const url = new URL(to, location.origin);
  history.replaceState(history.state, '', url.pathname + url.search + url.hash);
  dispatchEvent(new CustomEvent('vibz:url'));
}

// Chemin de retour sûr (uniquement interne). « /\site » ou un caractère invisible au début
// mèneraient ailleurs : refusés.
export function safePath(p, fallback) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(p)) return fallback;
  try {
    const url = new URL(p, location.origin);
    if (url.origin !== location.origin || url.pathname.startsWith('/api')) return fallback;
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Fenêtres par-dessus l'écran (feuilles, fenêtres, menus, stories, photo agrandie) : le bouton
// retour d'Android et le geste retour les ferment une à une, au lieu de quitter l'écran resté
// dessous. Tant qu'au moins une est ouverte, une entrée d'historique (à la même adresse) est en
// place ; elle est retirée quand la dernière se ferme.
// ---------------------------------------------------------------------------
const layers = [];
let guarded = false; // l'entrée « fenêtre ouverte » est en place
let rewinding = false; // retrait de cette entrée en cours (retour lancé par l'application)
let queued = null; // navigation demandée pendant ce retrait
let popping = false; // fenêtre fermée par le bouton retour : son entrée est déjà partie
let rewindTimer = 0;
let guardBase = ''; // adresse de l'écran sous les fenêtres

const here = () => location.pathname + location.search;

function pushGuard() {
  if (guarded || rewinding) return;
  try {
    guardBase = here();
    history.pushState({ ...(history.state || {}), layer: 1 }, '');
    guarded = true;
  } catch {
    /* historique indisponible (rare) : la fenêtre se ferme toujours par sa croix */
  }
}

// À appeler à l'ouverture ; la fonction rendue est à appeler à la fermeture (croix, fond, geste…)
export function openLayer(close) {
  const layer = { close };
  layers.push(layer);
  pushGuard();
  return () => {
    const i = layers.indexOf(layer);
    if (i < 0) return;
    layers.splice(i, 1);
    // Dernière fenêtre fermée : l'entrée part. Une navigation lancée dans la foulée (même tâche) la
    // remplace plutôt que de revenir en arrière.
    if (!layers.length && !popping) queueMicrotask(rewind);
  };
}

export const layerCount = () => layers.length;

// Changement d'écran : toutes les fenêtres se ferment (la plus récente d'abord)
export function closeLayers() {
  for (const layer of layers.slice().reverse()) {
    try {
      layer.close();
    } catch (err) {
      console.error(err);
    }
  }
}

function rewind() {
  if (layers.length || !guarded || rewinding) return;
  guarded = false;
  rewinding = true;
  history.back();
  clearTimeout(rewindTimer);
  rewindTimer = setTimeout(settle, 800); // si l'événement « popstate » ne venait pas
}

function settle() {
  if (!rewinding) return;
  rewinding = false;
  clearTimeout(rewindTimer);
  dispatchEvent(new CustomEvent('vibz:url'));
  if (layers.length) pushGuard(); // une fenêtre s'est ouverte pendant le retrait
  const next = queued;
  queued = null;
  if (next?.back) goBack(next.back);
  else if (next) navigate(next.to, { replace: next.replace });
}

// Sur « popstate » : true si l'événement ne concernait qu'une fenêtre (l'écran ne change pas)
export function popLayer() {
  if (rewinding) {
    settle();
    return true;
  }
  if (!guarded) return false;
  guarded = false;
  // Le navigateur est allé plus loin que l'écran sous les fenêtres (Chrome saute les entrées
  // ajoutées sans geste de l'utilisateur) : vraie navigation, les fenêtres se ferment
  if (here() !== guardBase) {
    closeLayers();
    return false;
  }
  const top = layers[layers.length - 1];
  popping = true;
  try {
    top?.close();
  } catch (err) {
    console.error(err);
  } finally {
    popping = false;
  }
  // D'autres fenêtres restent ouvertes (ou celle-ci a refusé de se fermer : envoi en cours)
  if (layers.length) pushGuard();
  dispatchEvent(new CustomEvent('vibz:url'));
  return true;
}

// Rechargement de la page avec une entrée « fenêtre ouverte » : elle redevient une page normale
try {
  if (history.state?.layer) {
    const { layer: _layer, ...rest } = history.state;
    history.replaceState(Object.keys(rest).length ? rest : null, '');
  }
} catch {
  /* sans conséquence */
}

export function compile(path) {
  const keys = [];
  const re = new RegExp(
    `^${path.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === ':' ? c : `\\${c}`)).replace(/:(\w+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    })}/?$`,
  );
  return { re, keys };
}

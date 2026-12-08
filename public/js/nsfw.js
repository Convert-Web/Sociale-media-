// Contrôle des images avant l'envoi, fait sur le téléphone (NSFWJS, licence MIT : rien ne part
// ailleurs). Une photo ou une vidéo qui semble pornographique est quand même publiée, mais masquée
// jusqu'à la décision de l'administration. Les fichiers (≈ 5 Mo) ne sont téléchargés qu'au moment
// de publier une photo ou une vidéo, puis gardés par le navigateur. Au moindre souci (appareil trop
// ancien, réseau lent), la publication part sans contrôle : les signalements prennent le relais.
const BASE = '/vendor/nsfwjs-4.4.0/';
// Catégories du modèle : Drawing, Hentai, Neutral, Porn, Sexy. Seules les deux premières comptent :
// un maillot de bain (« Sexy ») ne bloque rien.
const EXPLICIT = new Set(['Porn', 'Hentai']);
const LIMIT = 0.6;
const SIDE = 224; // taille d'image attendue par le modèle

let model = null;

function script(src) {
  return new Promise((resolve, reject) => {
    if (window.nsfwjs) return resolve();
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      el.remove();
      reject(new Error('Contrôle des images indisponible'));
    };
    document.head.append(el);
  });
}

// Chargement d'avance (dès l'écran « Publier ») : prêt quand on touche le bouton
export function warmNsfw() {
  if (!model) {
    model = script(`${BASE}nsfwjs.min.js`).then(() => window.nsfwjs.load(BASE, { size: SIDE }));
    model.catch(() => (model = null));
  }
  return model;
}

// Image (Blob, ou toile déjà dessinée) ramenée à la taille du modèle
async function toCanvas(source) {
  if (source instanceof HTMLCanvasElement) return source;
  const bitmap = await createImageBitmap(source);
  const c = document.createElement('canvas');
  c.width = SIDE;
  c.height = SIDE;
  c.getContext('2d').drawImage(bitmap, 0, 0, SIDE, SIDE);
  bitmap.close?.();
  return c;
}

const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('Contrôle trop long')), ms));

// true : au moins une image semble pornographique ; false : rien de tel ; null : contrôle impossible
export async function looksExplicit(sources, { wait = 15000 } = {}) {
  const list = sources.filter(Boolean);
  if (!list.length) return null;
  try {
    return await Promise.race([
      (async () => {
        const net = await warmNsfw();
        for (const source of list) {
          const scores = await net.classify(await toCanvas(source), 5);
          const explicit = scores.filter((s) => EXPLICIT.has(s.className)).reduce((sum, s) => sum + s.probability, 0);
          if (explicit >= LIMIT) return true;
        }
        return false;
      })(),
      timeout(wait),
    ]);
  } catch {
    return null;
  }
}

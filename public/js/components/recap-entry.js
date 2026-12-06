// Récap de l'année mis en avant en décembre et en janvier (heure de Paris) : bannière de la boîte
// de réception et ligne du menu de son profil. Le récap lui-même (views/recap.js) n'est chargé
// qu'à son ouverture.
import { h, icon } from '../dom.js';
import { navigate } from '../router.js';

const PARIS = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric' });
function paris() {
  const parts = Object.fromEntries(PARIS.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month) };
}
export const parisMonth = () => paris().month;

// Année du récap à proposer maintenant (null hors saison)
export function recapEntryYear() {
  const { year, month } = paris();
  if (month === 12) return year;
  if (month === 1) return year - 1;
  return null;
}

// Bannière « Ton récap 2026 est prêt » (boîte de réception)
export function recapBanner() {
  const year = recapEntryYear();
  if (!year) return null;
  return h('a', {
    class: 'recap-banner',
    href: '/recap',
    onclick: (e) => {
      e.preventDefault();
      navigate('/recap');
    },
  },
  h('span', { class: 'recap-banner-year', 'aria-hidden': 'true' }, String(year)),
  h('span', { class: 'recap-banner-text' }, h('b', null, `Ton récap ${year} est prêt`), h('small', null, 'Tes chiffres de l’année')),
  icon('chevron', 'icon-sm'));
}

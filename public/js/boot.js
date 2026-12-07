/* AURUM — démarrage. Script classique, minuscule et indépendant du reste.
   Mises à jour : une fois l'application lancée, elle se met à jour d'elle-même (js/update.js).
   Filet de sécurité : si l'application gardée sur le téléphone ne démarre pas, la version est
   vérifiée ici et la nouvelle se charge d'office. */
// Session demandée tout de suite, pendant que les scripts de l'application se téléchargent
try {
  window.__vibzSession = fetch('/api/session', { credentials: 'same-origin', headers: { 'x-vibz': '1' } });
  window.__vibzSession.catch(function () {});
} catch (e) {
  window.__vibzSession = null;
}
// Hauteur réelle de l'écran (iOS 26 peut compter la barre d'état en trop dans les unités vh)
(function () {
  var set = function () {
    document.documentElement.style.setProperty('--app-h', window.innerHeight + 'px');
  };
  set();
  window.addEventListener('resize', set);
  window.addEventListener('orientationchange', function () {
    setTimeout(set, 250);
  });
})();
// Thème choisi (Système, Clair, Sombre) appliqué avant le premier affichage
try {
  var theme = localStorage.getItem('vibz:theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch (e) {
  /* stockage indisponible */
}
// Page noire au départ (fil, vidéo, page d'entrée, LIVE, caméra) : l'écran de démarrage est noir
// aussi, sans éclair clair avant elle (retiré dès que la page est affichée, js/app.js)
if (/^\/(?:$|rejoindre|abonnements|amis|creer|live\/|@[^/]+\/video\/)/.test(location.pathname)) {
  document.documentElement.classList.add('boot-dark');
}

// Installation de l'application (Android, ordinateur) : le navigateur la propose dès que possible.
// Sa demande est gardée pour les boutons « Installer l'appli » (js/install.js), sans le bandeau
// qu'il afficherait sinon en bas de l'écran, par-dessus l'application.
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  window.__vibzInstall = e;
  document.dispatchEvent(new Event('vibz:install'));
});
window.addEventListener('appinstalled', function () {
  window.__vibzInstall = null;
  window.__vibzInstalled = true;
  document.dispatchEvent(new Event('vibz:install'));
  document.dispatchEvent(new Event('vibz:installed'));
});

(function () {
  if (!('serviceWorker' in navigator)) return;
  setTimeout(function () {
    if (window.__vibzStarted || !navigator.serviceWorker.controller) return;
    navigator.serviceWorker.controller.postMessage({ type: 'check-version' });
  }, 9000);
  navigator.serviceWorker.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'updated' && !window.__vibzStarted) location.reload();
  });
})();

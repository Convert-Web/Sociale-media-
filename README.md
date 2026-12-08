# AURUM — des vidéos courtes, créées par toi

Application complète de vidéos courtes en plein écran, avec ce qui la distingue : **l'Actu**,
l'actualité du jour des médias (articles, podcasts, vidéos) à laquelle chacun peut **réagir en
vidéo**. Fil « Pour toi » personnalisé par un algorithme, « Abonnements » et « Amis », commentaires,
sons réutilisables, Duo, Stitch, stories 24 h, LIVE avec cadeaux, messagerie (réactions, réponses,
photos), profils, recherche, récap de l'année, studio créateur et administration. Entièrement en
français, pensée d'abord pour le téléphone, installable comme une application.

AURUM a sa propre identité (nom, logo, couleurs) : aucune marque, aucun logo ni aucun contenu d'un
autre service n'est repris. Les vidéos et musiques de démonstration sont générées par calcul
(`scripts/make-demo.js`).

**Le design d’AURUM** : fond « encre » le soir, « papier » chaud le jour, dégradé de marque violet →
rose et touches d’or (le point qui marque l'onglet ouvert). Le logo, c'est l'auréole : *auréole* vient du latin *aureola*,
« la couronne d'or », tiré d'*aurum*. Un A blanc surmonté de son auréole, sur le dégradé violet → rose de
l'appli ; dans les en-têtes, le nom AURUM porte l'auréole au-dessus du A, et l'onglet du navigateur a une
version plus épaisse, lisible en tout petit. Formes douces (photos de profil et icônes en « squircle », boutons en pilule). Dans le fil, chaque vidéo ou photo
remplit tout l'écran, bord à bord et toujours cadrée de la même façon, sans flou ni voile sombre :
les onglets, la barre d'actions (J'aime, commentaires, favoris, partage), le nom avec son bouton
« Suivre » et le dock de navigation sont posés directement dessus, lisibles grâce à une ombre
discrète autour des lettres et des icônes. Titres en Bricolage Grotesque, textes en Inter
(polices libres, licence SIL OFL, servies par l'application : `public/fonts`).

---

## Fonctionnalités

| | |
|---|---|
| **Sujet du jour** | Chaque jour à 19 h (heure de Paris), le même sujet pour tout le monde, choisi automatiquement : un thème par jour de la semaine (débat le lundi, défi le mardi, l'actu du jour le mercredi — sujets sensibles écartés —, souvenir, pour rire, montre-nous, conseil), tiré d'une réserve où rien ne se répète. Notification à tous à 19 h (tâche planifiée Vercel, réglable dans Réglages → Notifications). On répond en vidéo (15 s proposées), en photo ou en texte ; les réponses des autres se débloquent une fois qu'on a répondu (page du sujet et « Pour toi »). Le lendemain, la réponse publique la plus aimée (sans compter son propre J'aime) gagne l'Or du jour, et son auteur est prévenu. Série de jours d'affilée, carte en tête du fil tant qu'on n'a pas répondu, puce « Sujet du jour » sur les réponses. Administration → Sujet du jour : les 7 prochains jours, sujet partenaire programmé avec un lot (il passe avant le choix automatique), réponses par jour. |
| **Fil vertical** | Une vidéo par écran, glisser pour la suivante, lecture immédiate et préchargement des suivantes (téléchargement par morceaux, lecture progressive). Toucher : pause ; double toucher : J'aime avec cœur animé ; appui long : vitesse (×0,5 à ×2), « Pas intéressé », masquer un créateur, enregistrer, copier le lien, signaler. Barre de lecture déplaçable, son activable, flèches et raccourcis clavier sur ordinateur, indicateur d'attente du réseau. En revenant au fil (après un profil, une vidéo, les messages), on retrouve la même vidéo au même instant ; toucher à nouveau Accueil charge de nouvelles vidéos. **Démarrage instantané** : pendant qu'on regarde, les vidéos suivantes se téléchargent (la prochaine en entier, celle d'après aussi sur une bonne connexion, le début des deux suivantes) et restent gardées sur le téléphone (environ 250 Mo, cache du service worker, conservé d'une visite à l'autre) ; les vidéos pas encore vues sont notées « À suivre », et à la prochaine ouverture le fil démarre aussitôt sur elles, sans attendre le serveur ni le réseau. Photos en carrousel et publications texte sur fond coloré dans le même fil. **Image fixe** : vidéos et photos en plein écran (une vidéo horizontale est recadrée au centre ; dans le montage, des bandes montrent ce qui sera coupé), le fil ne glisse que de haut en bas, les photos d'un carrousel seulement de côté, sans rebond, sans zoom à deux doigts et sans image qu'on traîne. |
| **L'Actu** | Onglet dédié : la une (choisie par l'administration ou la plus récente), « Le brief » des titres du moment, « Ça fait réagir » (l'actualité la plus commentée en vidéo), podcasts « À écouter » avec un lecteur qui continue de jouer pendant la navigation (commandes de l'écran verrouillé, reprise là où on s'était arrêté), vidéos des médias « À regarder » (lecteurs intégrés sans cookie), rubriques Monde, Économie, Tech, Sciences, Culture, Sport, Planète. Fiche de chaque actualité : résumé du média, « Lire sur … », partage, et **« Réagir en vidéo »** : la vidéo publiée porte « Réagit à : … » dans les fils et apparaît sur la fiche. Lu dans les flux publics des médias (RSS, chaînes YouTube, podcasts) relus toutes les 20 minutes ; seuls le titre, le court résumé, l'image et le lien sont gardés, jamais l'article. Sources gérées dans l'administration (ajout par adresse, recherche de podcasts, rubrique, retrait). |
| **« Pour toi »** | Algorithme maison : qualité (J'aime, commentaires, partages, favoris, republications rapportés aux spectateurs), temps regardé, fraîcheur, coup de pouce aux nouvelles vidéos, variété (créateurs et sons), part de découverte, et centres d'intérêt appris de chaque compte (créateurs, hashtags, sons, catégories) qui s'estompent avec le temps. Les candidates viennent de plusieurs réserves : les 250 plus récentes, celles qui marchent cette semaine, un tirage parmi les plus aimées de toujours (une bonne vidéo ancienne peut revenir) et celles des créateurs, hashtags et abonnements de chacun ; leurs compteurs sont tenus à jour par la base, sans rien recompter. Choix des thèmes à l'inscription, remise à zéro et fil non personnalisé dans les réglages. Ouvert sans compte. |
| **Abonnements, Amis** | Onglets du haut du fil : « Pour toi », « Abonnements » (vidéos et republications des comptes suivis), « Amis » (abonnements réciproques, comptes suggérés). |
| **Interactions** | J'aime, commentaires (réponses, J'aime, « Aimé par le créateur », épinglage, suppression, signalement, @mentions et #hashtags suggérés ; sur ordinateur, dans un panneau à côté de la vidéo), favoris privés, republications, partage (message à plusieurs amis, copier le lien, WhatsApp, Facebook, X, e-mail, SMS, partage du téléphone), enregistrement de la vidéo. |
| **Stories 24 h** | Rangée en haut de la Boîte et des Messages, anneau autour de la photo de profil. Lecteur plein écran : barres de progression, toucher à gauche ou à droite, maintenir pour la pause, glisser pour fermer ou passer au compte suivant. Story en photo, en vidéo (60 s) ou en texte sur fond de couleur (onglet « Story » de l'écran de création), effacée au bout de 24 h. « J'aime » et liste des vues pour l'auteur seulement ; réponses et réactions envoyées en message avec la miniature (elles comptent pour la flamme). Compte privé : abonnés seulement ; rien en cas de blocage. |
| **Récap de l'année** | En décembre et en janvier, une bannière « Ton récap 2026 est prêt » (l'année suit le calendrier) dans la Boîte, et une ligne dans le menu du profil. Diaporama plein écran façon story (toucher, maintenir pour la pause, glisser vers le bas pour fermer, flèches au clavier) : vidéos regardées et minutes, créateurs et hashtags préférés, j'aime et commentaires donnés, publications, vues et abonnés reçus, la publication qui a le plus plu, messages, complice de l'année, flamme record, LIVE, et un style (« Œil de lynx », « Pilier de la discussion »…). Chiffres à l'heure de Paris, sans les comptes bloqués ni suspendus. À la fin, une image 1080 × 1920 dessinée par le serveur, à partager en story ou à enregistrer ; le compte préféré n'y figure que s'il est public. Réservé au compte lui-même, jamais gardé en cache. |
| **Créer** | Caméra : image entière au format réel de la caméra (ce qu'on voit est ce qui est filmé), zoom comme sur l'iPhone (0,5× ultra grand-angle quand le téléphone en a un, 1×, 2×, et pincer pour ajuster, même pendant le tournage), 15 s, 60 s ou 3 min, en plusieurs prises (toucher ou maintenir), minuteur 3 s / 10 s, filtres, flash, caméra avant/arrière (changeable entre deux prises), son ajouté joué pendant le tournage. Import depuis l'appareil (vidéos .MOV d'iPhone comprises, H.264 ou HEVC, filmées debout ou à l'horizontale : durée et dimensions lues dans le fichier lui-même). Montage : textes (couleurs, fond, contour, taille) et autocollants déplaçables au doigt, filtres, son ajouté avec volumes, couverture choisie image par image. Description avec hashtags et mentions, catégorie, « Qui peut voir » (tout le monde, amis, moi), commentaires / Duo / Stitch / téléchargement autorisés ou non, brouillons gardés sur l'appareil. Mode Photo (jusqu'à 20 photos) et mode Texte. Envoi en arrière-plan, en qualité d'origine, reprenable après une coupure, avec sa vignette de progression en tête du profil ; la vidéo y prend sa place dès qu'elle est en ligne. Modifier, épingler ou supprimer une publication depuis le partage, l'appui long ou le clic droit. |
| **Sons** | Chaque vidéo crée son « son original », réutilisable par tous (« Utiliser ce son ») ; page du son (écoute, favoris, vidéos qui l'utilisent), bibliothèque de sons populaires et favoris. |
| **Duo et Stitch** | Duo : ta vidéo à côté de l'originale, sons mélangés. Stitch : jusqu'à 5 s de l'originale, puis ta suite. Montés dans le navigateur, autorisés ou non par chaque créateur. |
| **LIVE** | Passer en LIVE depuis la caméra (titre, retourner, couper le micro), abonnés prévenus, spectateurs avec ou sans compte, commentaires, cœurs, cadeaux animés, compteur de spectateurs, bilan (durée, spectateurs, cœurs, diamants, nouveaux abonnés). Vidéo directe entre appareils (WebRTC), reconnexion automatique. Avec Cloudflare Realtime (gratuit, à régler) : relais pour les réseaux qui bloquent le direct, et diffusion où le téléphone du créateur n'envoie l'image qu'une fois (300 spectateurs par défaut au lieu de 25) ; si la diffusion tombe en panne, retour à l'image directe. |
| **Pièces et cadeaux** | Portefeuille : recharges par Stripe Checkout (carte, Apple Pay, Google Pay) avec webhook signé et sans double crédit, ou achats simulés en développement ; 9 cadeaux ; les créateurs reçoivent des diamants ; historique. |
| **Profils** | Photo (recadrage), anneau LIVE, compteurs, Suivre / Message, comptes similaires, bio et lien, onglets Vidéos (épinglées en tête), Republications, Favoris, J'aime (privé par défaut) ; listes d'abonnés, d'abonnements et d'amis ; compte privé avec demandes d'abonnement ; bloquer, retirer un abonné, signaler. |
| **Faire venir, faire rester** | **Invitations** : chacun a son lien « Rejoins-moi sur AURUM » (Profil → menu, Boîte de réception, carte « Bien démarrer ») ; la personne invitée arrive sur une page d'entrée à son nom (« Camille t'invite sur AURUM »), et à son inscription elle suit déjà celle qui l'a invitée, qui est prévenue (« a rejoint AURUM grâce à ton invitation », avec de quoi suivre en retour) ; le nombre d'amis venus grâce à soi s'affiche, et chaque ami inscrit rapporte des pièces à offrir en cadeaux pendant les LIVE (20 par défaut ; un numéro ne rapporte qu'une fois, 5 amis par jour et 50 au total). **Vidéo partagée** : un lien vers une vidéo s'ouvre même sans compte, avec « Rejoindre AURUM » (le reste de l'application demande un compte). **Liens qui donnent envie de cliquer** : collé dans WhatsApp, iMessage, Snapchat, Instagram, Messenger ou X, chaque lien a son propre aperçu, une image dessinée par le serveur aux couleurs d'AURUM : l'image de la vidéo avec le nom, la légende et « Regarder sur AURUM » ; « Camille t'invite sur AURUM » avec sa photo pour une invitation ; la question pour le Sujet du jour (avec le nombre de réponses et un bouton Partager sur sa page) ; le profil, le LIVE en cours, l'actualité, le hashtag ou le son. Rien de privé n'y apparaît : seul ce qu'une personne sans compte peut voir est décrit. **Flammes 🔥** : chaque jour (heure de Paris) où deux personnes s'écrivent toutes les deux, leur flamme prend +1. **Flamme boostée** : un jour où chacune envoie une vidéo compte double, et une réponse en vidéo en moins d'une heure (« réponse éclair ») ajoute +1 ; la pastille passe en dégradé et la conversation dit quoi faire (« réponds en vidéo avant 21:40 »). **Paliers** : 🔥 Flamme (2), 💥 Brasier (10), ☄️ Comète (30), 💎 Diamant (60), 👑 Légende (100), chacun avec sa couleur ; un toucher sur la pastille ouvre « Votre flamme » : progression vers le palier suivant, ce qui compte aujourd'hui, record du duo, règles. **Rallumer** : un jour oublié se rattrape une fois par semaine, si le lendemain chacun envoie une vidéo (🕯️ en attendant). Félicitations une seule fois à l'allumage, à chaque palier, au rallumage et au record battu ; ⏳ quand elle s'éteint ce soir, et rappel à 19 h (même tâche planifiée que le Sujet du jour) à qui n'a pas encore écrit, ou aux deux quand elle est à rallumer. **Bien démarrer** : sur son profil, une carte suit 5 étapes (photo, bio, suivre 3 comptes, première vidéo, inviter un ami) et propose la prochaine d'un toucher. **Ouverture instantanée** : la dernière session connue sur le téléphone s'affiche tout de suite, confirmée par le serveur juste après. |
| **Explorer et recherche** | Catégories, hashtags tendance, vidéos populaires ; recherche avec suggestions et historique, onglets Top, Comptes, Vidéos, Sons, Hashtags, LIVE ; pages des hashtags. |
| **Boîte de réception** | Nouveaux abonnés, activité filtrable et regroupée (« Léa et 3 autres personnes ont aimé ta vidéo »), demandes d'abonnement, messagerie en temps réel (« Vu », « écrit… », vidéos partagées, vidéos filmées ou choisies sur le téléphone et envoyées en qualité d'origine avec leur pourcentage d'envoi, photos, émojis, signalement), réactions (appui long, clic droit, ou double toucher pour ❤️), réponse à un message précis (glisser vers la droite), retrait d'un message pour tout le monde, grands émojis, réglage « Qui peut t'envoyer des messages ». Les photos envoyées en message ne sont visibles que des deux personnes, comme les vidéos. Une vidéo envoyée en message n'est visible que des deux personnes (adresse réservée `/media/dm`, jamais gardée par le réseau de Vercel) ; signalée, l'administration peut la voir et la supprimer. |
| **Groupes** | Comme sur WhatsApp : « Nouveau message » → « Nouveau groupe », on coche les personnes (récents et amis, suggestions, recherche), puis on donne un nom et une icône (24 émojis) ; 256 membres au plus. Dans le groupe : le prénom de chacun au-dessus de ses messages, réponses, réactions, photos et vidéos, publications envoyées depuis « Partager », « écrit… », « Vu par tous », séparateur « Non lus » à l'ouverture, lignes d'évènements (« Zoé a ajouté Noah »). Fiche du groupe : sourdine, liste des membres, « Écrire à … en privé », quitter ; les admins ajoutent, retirent, nomment d'autres admins, renomment et changent l'icône. Le créateur est admin ; si le dernier admin s'en va, le membre le plus ancien le devient ; le groupe disparaît avec son dernier membre. On n'ajoute que des personnes qui acceptent nos messages (réglage « Qui peut t'envoyer des messages », blocages), et les messages d'un compte bloqué sont cachés. Photos et vidéos réservées aux membres. Notifications au nom du groupe (« 🎉 Les copains », « Zoé : … »), regroupées sur le téléphone, aucune en sourdine. **Tout le monde 🗺️** : un groupe où chaque compte d'AURUM est inscrit d'office, épinglé en tête des messages, en sourdine au départ (notifications réactivables), qu'on ne peut pas quitter ; on y écrit et on y partage des publications, sans photos ni vidéos. L'administration y retire les messages qui dérapent (« Message retiré par un admin ») et peut en exclure un compte, puis le réintégrer. |
| **Notifications** | Dans l'application ouverte : une bannière descend du haut de l'écran (photo de la personne, aperçu, vignette de la vidéo ; toucher pour ouvrir, glisser vers le haut pour fermer) avec un son maison court et pétillant, synthétisé dans le navigateur (aucun fichier) ; rien pendant le tournage ou un LIVE, et une petite bulle sonore seulement dans la conversation ouverte. Sur le téléphone (Web Push) : le nom et la photo de la personne en titre, les messages d'une même personne regroupés (« 3 nouveaux messages »), les J'aime d'une même vidéo aussi (« Léa et 2 autres personnes… », mis à jour sans resonner), et la pastille de l'icône de l'application indique le nombre de nouveautés. Réglages : son et bannières sur cet appareil, et choix de ce qui prévient (messages, commentaires, mentions, abonnés, LIVE, J'aime et cadeaux). |
| **Studio créateur** | Vues, temps regardé, J'aime, commentaires, nouveaux abonnés et diamants sur 7, 28 ou 60 jours, graphique jour par jour avec tableau, meilleures vidéos, derniers LIVE. |
| **Confidentialité, sécurité** | Compte privé, vidéos aimées visibles ou non, blocages, filtre automatique des propos (refus ou avertissement + signalement), publication masquée dès que 3 personnes différentes l'ont signalée, en attendant la décision de l'administration (son auteur voit « En vérification »), photos et vidéos contrôlées sur le téléphone avant l'envoi (NSFWJS : une image pornographique est publiée masquée et signalée), code de confirmation par e-mail à l'inscription (facultatif), export des données (RGPD), suppression du compte, mots de passe chiffrés (scrypt), sessions httpOnly, protection CSRF, limitation des tentatives, CSP stricte, vérification binaire des fichiers, âge minimal de 13 ans. Un compte par numéro de téléphone (seule une empreinte est gardée ; vérification par SMS possible). Fichiers des vidéos privées réservés à ceux qui peuvent les voir, y compris par les sons. Vues, partages et temps regardé impossibles à gonfler par des appels répétés. |
| **Administration** | Vue d'ensemble (comptes, vidéos, vues, LIVE, ventes, espace vidéo, et état des services gratuits avec la consommation du mois : vidéos R2, messages instantanés Ably, LIVE Cloudflare), signalements (supprimer, arrêter un LIVE, suspendre), comptes (badge vérifié, suspension, administrateurs), publications, audience sans cookie, informations légales, contenu de démonstration, erreurs des navigateurs. |
| **Page d'entrée** | Sans compte, on arrive d'abord sur une page d'entrée (« Créer un compte », « Déjà inscrit ? Se connecter ») : le fil, l'Actu, les profils et les liens partagés sont réservés aux membres. En haut, les vraies vidéos publiques d'AURUM en éventail, qui arrivent puis flottent doucement, avec l'émoji de chaque publication en autocollant ; celle du milieu joue en boucle, sans le son, sur un bon réseau (vidéo de 10 Mo au plus, téléchargée par morceaux comme dans le fil, arrêtée dès qu'on quitte la page), sinon son image ; rien ne bouge si le téléphone demande moins d'animations. Bouton couleur or ; sur ordinateur, l'éventail à gauche et le texte à droite. L'écran de démarrage est noir lui aussi (comme avant le fil), sans éclair clair. Un lien partagé est gardé en mémoire (« Connecte-toi pour voir la vidéo de @… ») et s'ouvre juste après la connexion ou l'inscription. L'aide et les pages légales restent ouvertes. |
| **Application** | Thème clair / sombre (fil toujours sombre), **bouton « Installer l'appli »** (page d'entrée, menu du profil, Réglages, Aide, barre latérale sur ordinateur ; caché une fois l'appli installée) : sur Android et sur ordinateur (Chrome, Edge, Samsung Internet), il ouvre la fenêtre d'installation du navigateur, l'appli se télécharge et rejoint l'écran d'accueil ou les applications, avec son icône ; sur iPhone et iPad, Apple réserve les téléchargements à l'App Store, alors un guide montre où toucher dans Safari (Partager → « Sur l'écran d'accueil », selon l'appareil et la version d'iOS) ; sur Mac, « Ajouter au Dock » ; ouvert depuis Instagram, TikTok ou Snapchat, il explique comment rouvrir AURUM dans le vrai navigateur (avec « Copier le lien »). **Mises à jour automatiques** (nouvelle version cherchée toutes les minutes et à chaque réponse du serveur, téléchargée en arrière-plan, mise en place d'un bloc quand l'application passe en arrière-plan, à l'ouverture ou au changement d'écran ; jamais pendant un envoi, à la caméra, en LIVE ou pendant qu'on écrit), pages légales (mentions, CGU, CGV des pièces, confidentialité), aide et règles de la communauté. |

## Qualité, sécurité, conformité

- **Sécurité** : HTTPS imposé (redirection et HSTS « preload »), politique de sécurité du contenu
  (CSP), cookie de session `HttpOnly`/`Secure`/`SameSite`, en-tête anti-CSRF sur toute l'API, et
  toute écriture venue d'un autre site refusée (`Sec-Fetch-Site`) ; fenêtre isolée des autres sites
  (`Cross-Origin-Opener-Policy`), réponses de l'API réservées à AURUM (`Cross-Origin-Resource-Policy`) ;
  le serveur ne contacte jamais une adresse interne (notifications du téléphone et flux de l'Actu,
  vérifié jusqu'au moment de la connexion) ; clé de la tâche planifiée comparée à durée constante ;
  liens de retour limités aux adresses du site ; mots de passe chiffrés (scrypt) ; aucune clé d'API
  côté navigateur (Stripe, Brevo, traduction, base de données : uniquement sur le serveur).
- **Anti-spam** : limites par adresse IP (connexion, créations de compte, API), champ piège et
  délai minimal à l'inscription, rafales limitées par compte (publications, commentaires,
  messages), compte bloqué après des essais de mot de passe ratés, e-mails jetables refusés,
  filtre des propos.
- **Accessibilité** : contrastes AA (4,5:1) en thème clair et sombre, textes de remplacement des
  images, libellés des champs et des boutons ; audit axe-core sur 48 pages, en clair, en sombre et
  sans compte : aucune erreur, sauf le zoom désactivé exprès (l'affichage est verrouillé comme une appli).
- **Référencement** : titre et description par page, aperçu des liens (Open Graph, X/Twitter)
  avec adresses complètes, propre à chaque lien partagé (page servie par le serveur, image
  1200 × 630 de moins de 300 Ko gardée par le CDN), `robots.txt`, `sitemap.xml`, vraie page 404.
- **Qualité des vidéos** : vidéos importées publiées telles quelles, jamais recompressées ;
  caméra de l'appli en 1080p à 16 Mb/s (le débit de l'appareil photo de l'iPhone) et son à
  192 kb/s ; montages (son ajouté, Duo, Stitch) en 1080p au même débit ; photos jusqu'à 2560 px ;
  images d'aperçu des vidéos en 1440 px.
- **Vitesse** : écrans rares (caméra, LIVE, portefeuille, studio, administration) chargés à la
  demande, icônes compressées (pngquant), cache long des polices et images, application gardée
  sur le téléphone (service worker), ouverture instantanée ; aucun flou d'arrière-plan (très coûteux
  au-dessus d'une vidéo ou de la caméra), images décodées hors du fil principal.
- **Tout prêt d'avance** (`public/js/prefetch.js`) : dès l'ouverture, les écrans principaux (Boîte,
  Messages et les 6 conversations les plus récentes, Activité, son profil, Abonnements, Amis,
  Explorer, Actu, LIVE, stories, Sujet du jour) sont téléchargés en coulisse et relus régulièrement
  tant qu'on se sert de l'application ; un écran ouvert s'affiche aussitôt, sans roue. Sur un bon
  réseau viennent ensuite leurs photos, le début de leurs vidéos (vidéos partagées en message
  comprises) et le code des écrans rares ; une vidéo reçue en message se charge dès qu'elle arrive
  à l'écran ; toucher un profil ou une vidéo lance sa page avant même que le doigt se lève. Rien de
  périmé : une action (message, abonnement, J'aime…) fait oublier ce qu'elle change, ce qui arrive
  en temps réel aussi, et toucher à nouveau un onglet ou tirer un fil le relit au serveur. Une
  conversation lue d'avance n'est pas marquée comme lue (le « Vu » reste exact) ; elle l'est à son
  ouverture. Réseau lent (3G) ou mode « économie de données » : seulement les textes. Mesuré sur un
  téléphone simulé : en 4G, les écrans s'ouvrent en moins de 30 ms au lieu de 0,1 à 0,5 s ; en 3G,
  10 écrans sur 12 en moins de 50 ms au lieu de 0,6 à 5 s.
- **Téléphone (Android, iPhone)** : le bouton retour et le geste retour ferment d'abord la fenêtre
  ouverte (commentaires, partage, menu, stories, photo agrandie), une à une, sans entrée
  d'historique fantôme ; copie des liens possible même dans les navigateurs intégrés aux autres
  applications (sinon le lien s'affiche, prêt à copier).
- **Accès à la caméra** : la question « Autoriser ? » vient du navigateur, qui seul peut la retenir
  (Chrome le fait après « Autoriser » ; Safari la repose tant que le site est sur « Demander »,
  et Apple ne garde pas la réponse d'une appli ajoutée à l'écran d'accueil). Quand le téléphone
  la repose, la caméra et le LIVE proposent une fois « Règle-la une fois pour toutes », avec les
  étapes exactes de l'appareil (Safari, écran d'accueil de l'iPhone, Chrome sur Android) ; accès
  refusé ou caméra prise par une autre appli : message clair et « Réessayer ». Question reprise
  dans l'Aide.
- **Données personnelles** : politique de confidentialité (RGPD) complète, CGU, CGV, mentions
  légales (informations de l'éditeur à saisir dans Administration → Légal), bannière cookies
  (refuser aussi simple qu'accepter), mesure d'audience anonyme sans cookie.

## Démarrer sur son ordinateur

Prérequis : **Node.js 20.12 ou plus récent**.

```bash
npm install
npm run seed     # facultatif : 12 comptes et 14 vidéos de démonstration
npm start        # → http://localhost:3000
```

Le premier compte créé devient administrateur. Sans configuration, les données sont dans
`data/vibz.db`, les courriels s'affichent dans la console et les achats de pièces sont simulés.
La caméra et le LIVE demandent `localhost` ou une adresse en `https://`.

## Mettre en ligne

### Vercel + Turso (gratuit, sans serveur à gérer)

1. Crée une base sur [turso.tech](https://turso.tech) (région Europe) ; copie son adresse `libsql://…` et un jeton.
2. Importe ce dépôt sur [vercel.com](https://vercel.com) ; dans **Environment Variables**, ajoute `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN`.
3. Déploie, ouvre le site et crée ton compte en premier (administrateur).

Sur Vercel, sans autre réglage, messages et notifications se rafraîchissent toutes les quelques
secondes (pas de connexion permanente ; environ 5 s sur la Boîte, les messages et l'Activité) ; avec
Ably (gratuit), ils arrivent aussitôt. Le LIVE fonctionne aussi, sa signalisation passant par des
requêtes. Pour aller plus loin sans payer : [Services gratuits, pas à pas](#services-gratuits-pas-à-pas).

### Serveur classique (Railway, Fly.io, Render, VPS…)

```bash
NODE_ENV=production BASE_URL=https://ton-domaine.fr npm start
```

Avec Turso, ou un disque persistant pour `DATA_DIR`. Messages et notifications y arrivent
instantanément (Server-Sent Events).

### À configurer pour un lancement public

- **Paiements** : `STRIPE_SECRET_KEY` et le webhook `https://ton-domaine/api/billing/webhook`
  (événements `checkout.session.completed` et `checkout.session.async_payment_succeeded`) dans `STRIPE_WEBHOOK_SECRET`.
- **Courriels** : `BREVO_API_KEY` et `MAIL_FROM` (expéditeur validé), ou `SMTP_URL` ; ensuite,
  `EMAIL_VERIFICATION=1` demande un code reçu par e-mail à l'inscription.
- **Téléphone** : un numéro est demandé à l'inscription (un compte par numéro, seule une empreinte
  est conservée). Pour prouver qu'il appartient à la personne, active la vérification par SMS :
  `SMS_VERIFICATION=1`, `BREVO_API_KEY` et des crédits SMS Brevo (payants).
- **Invitations** : quand un ami crée son compte avec ton lien, tu gagnes des pièces (20 par défaut,
  5 amis par jour et 50 au total ; `INVITE_REWARD_COINS`, `INVITE_REWARD_DAILY`, `INVITE_REWARD_MAX`).
- **Vidéos, messages instantanés, LIVE** : Cloudflare R2, Ably et Cloudflare Realtime, gratuits,
  réglés pas à pas ci-dessous. Pour le LIVE, un autre serveur TURN convient aussi (`TURN_URL`,
  `TURN_USERNAME`, `TURN_CREDENTIAL`).
- **Modération** : une publication signalée par 3 personnes différentes est masquée en attendant ta
  décision (`REPORTS_TO_HIDE`, 0 pour ne jamais masquer automatiquement).
- **Informations légales** : Administration → Légal (éditeur, SIREN, médiateur…).
- **Démo** : retire le contenu de démonstration (Administration → Démo) avant d'ouvrir au public.

Toutes les options sont décrites dans [`.env.example`](.env.example).

## Services gratuits, pas à pas

Quatre services gratuits rendent AURUM plus rapide et plus solide en ligne. Aucun n'est
obligatoire : tant qu'un service n'est pas réglé, l'appli fonctionne comme avant. Ils s'ajoutent un
par un, dans n'importe quel ordre.

Pour chacun : crée le compte, récupère les clés, colle-les dans Vercel (ton projet → **Settings** →
**Environment Variables**), puis redéploie (**Deployments** → **⋯** → **Redeploy**). Les clés
restent sur le serveur, jamais dans l'appli. Administration → Vue d'ensemble montre ensuite l'état
de chaque service et ce qui a été consommé dans le mois.

### Messages instantanés : Ably

Sur Vercel, sans connexion permanente, messages et notifications arrivent toutes les quelques
secondes. Avec Ably, ils arrivent aussitôt, et le LIVE se connecte plus vite. Un serveur classique
n'en a pas besoin : il garde ses propres connexions.

1. Crée un compte gratuit sur [ably.com](https://ably.com), puis une application (le nom est libre).
2. Dans l'onglet **API Keys** de l'application, copie la clé créée avec elle, de la forme
   `xxxxxx.yyyyyy:zzzzzzzz`. Une autre clé convient si elle peut publier et s'abonner (*Publish* et
   *Subscribe*).
3. Dans Vercel : `ABLY_API_KEY` = cette clé. Redéploie.

L'administration affiche « Ably actif ». Si Ably refuse les envois (clé retirée, quota du mois
atteint), l'appli repasse d'elle-même à la relecture régulière et réessaie 5 minutes plus tard.

### Vidéos : Cloudflare R2

Sans R2, les vidéos sont gardées dans la base (Turso gratuit : 5 Go en tout) et passent par Vercel.
Avec R2, le téléphone envoie la vidéo directement chez Cloudflare et la lit de là, en qualité
d'origine. Gratuit chaque mois : 10 Go stockés, 1 million d'écritures, 10 millions de lectures, et
la sortie des vidéos ne coûte rien. AURUM s'arrête avant : 9,5 Go et 900 000 écritures par défaut
(`R2_MAX_GB`, `R2_MAX_WRITES`) ; au-delà, les nouvelles vidéos repartent dans la base.

1. Sur [dash.cloudflare.com](https://dash.cloudflare.com), ouvre **R2 object storage** et active
   R2. Cloudflare peut demander un moyen de paiement à cette étape : rien n'est facturé dans la
   part gratuite, et AURUM garde le stockage et les écritures en dessous.
2. Crée un bucket, par exemple `aurum-videos` : son nom va dans `R2_BUCKET`.
3. Dans le bucket : **Settings** → **CORS Policy** → **Add CORS policy** → onglet **JSON**. Colle
   ceci avec l'adresse de ton site (la même que `BASE_URL`, sans « / » à la fin), puis **Save** :

   ```json
   [{"AllowedOrigins":["https://ton-domaine.fr"],"AllowedMethods":["GET","PUT","HEAD"],"AllowedHeaders":["Content-Type","Range"],"ExposeHeaders":["ETag","Content-Range","Content-Length"],"MaxAgeSeconds":3600}]
   ```

4. Reviens à la page **R2 object storage** → **Account Details** : l'identifiant du compte
   (**Account ID**) va dans `R2_ACCOUNT_ID`. Puis **Manage** à côté de **API Tokens** →
   **Create Account API token**, permission **Object Read & Write**, limitée à ton bucket. Copie
   l'**Access Key ID** dans `R2_ACCESS_KEY_ID` et la **Secret Access Key** dans
   `R2_SECRET_ACCESS_KEY` : elle ne s'affiche qu'une fois.
5. Dans Vercel : `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` et `R2_BUCKET`. Bucket
   créé dans la juridiction européenne : ajoute
   `R2_ENDPOINT=https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com`. Redéploie.

L'administration affiche « Cloudflare R2 actif ». Les vidéos déjà publiées restent dans la base :
le bouton « Déplacer les … vidéos de la base » les range dans R2 par petits lots (interrompu, il
suffit de le relancer : il reprend là où il s'était arrêté). AURUM ne compte pas les lectures
faites par les téléphones : si l'audience grandit beaucoup, surveille-les dans le tableau de bord
de Cloudflare.

### LIVE : Cloudflare Realtime

Gratuit : 1 000 Go par mois pour le relais et la diffusion ensemble.

- **Le relais (TURN)** : le direct se connecte aussi sur les réseaux mobiles et Wi-Fi qui bloquent
  les liaisons directes entre téléphones.
- **La diffusion (SFU)** : le téléphone du créateur envoie son image une seule fois, Cloudflare la
  redistribue à chaque spectateur. 300 spectateurs par LIVE par défaut (`LIVE_MAX_VIEWERS_SFU`) au
  lieu de 25.

AURUM compte la consommation (temps regardé × débit plafonné du créateur, environ 0,72 Go par heure
regardée) et s'arrête à 900 Go par défaut (`CF_REALTIME_MAX_GB`), soit environ 1 250 heures
regardées par mois. Au-delà, les nouveaux spectateurs reçoivent l'image directement du téléphone du
créateur, comme sans Cloudflare, jusqu'au 1er du mois suivant.

1. Sur [dash.cloudflare.com](https://dash.cloudflare.com), ouvre **Realtime**.
2. Relais : **TURN Server** → crée une clé TURN. Son identifiant va dans `CF_TURN_KEY_ID`, son jeton
   d'API dans `CF_TURN_KEY_API_TOKEN` (le jeton ne s'affiche qu'une fois).
3. Diffusion : **Serverless SFU** → crée une application. Son **App ID** va dans `CF_SFU_APP_ID`,
   son **App Secret** dans `CF_SFU_APP_SECRET`.
4. Redéploie. L'administration affiche « LIVE Cloudflare » avec les gigaoctets du mois.

Les deux se règlent séparément ; le relais seul suffit à fiabiliser le direct. Si la diffusion
tombe en panne pendant un LIVE, les spectateurs repassent sur l'image du téléphone du créateur, dans
la limite de ses places (25 par défaut) ; les suivants voient « Ce LIVE est complet ».

### Courriels : Brevo

Gratuit : 300 courriels par jour (bienvenue, mot de passe oublié, code de confirmation).

1. Crée un compte sur [brevo.com](https://www.brevo.com), puis ajoute et valide ton adresse
   d'expéditeur dans ses réglages.
2. Dans les réglages de Brevo, crée une clé d'API.
3. Dans Vercel : `BREVO_API_KEY` = cette clé, et `MAIL_FROM` avec l'adresse validée (par exemple
   `AURUM <bonjour@ton-domaine.fr>`). Redéploie.
4. Essaie « Mot de passe oublié » avec ton compte : le courriel doit arriver. Ensuite seulement,
   `EMAIL_VERIFICATION=1` demande un code reçu par courriel à chaque inscription (120 codes par jour
   au plus, `EMAIL_CODE_DAILY_LIMIT`, pour rester sous les 300 courriels).

## Reprise de la base d'AURUM

Une base de l'ancienne application est reprise automatiquement au premier démarrage : comptes,
vidéos, abonnements et messages sont conservés. AURUM étant un cercle privé, **ses comptes
deviennent privés** (contenus visibles de leurs seuls abonnés, réglable ensuite par chacun), et les
publications des groupes privés restent visibles de leur seul auteur.

## Ce qui diffère d'un géant du secteur

Tout ce qui est listé ci-dessus fonctionne réellement ; certains éléments sont toutefois
dimensionnés pour une communauté qui démarre :

- **Algorithme** : il note environ 550 vidéos candidates à chaque page, tirées de plusieurs
  réserves, ce qui suffit largement au lancement ; à très grande échelle, il faudrait un index de
  candidats précalculé.
- **LIVE** : sans réglage, chaque spectateur reçoit l'image directement du téléphone du créateur
  (25 spectateurs par défaut, `LIVE_MAX_VIEWERS`). Avec la diffusion Cloudflare, le téléphone
  n'envoie l'image qu'une fois : 300 spectateurs par défaut (`LIVE_MAX_VIEWERS_SFU`), dans la limite
  de l'offre gratuite (environ 1 250 heures regardées par mois).
- **Montage** : filtres, textes et autocollants sont appliqués à la lecture (la vidéo d'origine
  n'est jamais recompressée) ; les sons ajoutés, Duos et Stitchs sont montés dans le navigateur, en
  temps réel. Pas d'effets de réalité augmentée ni de bibliothèque de musiques sous licence : les
  sons sont ceux des vidéos publiées sur AURUM.
- **Rémunération** : les diamants sont comptés mais pas encore convertibles en argent (il faudrait
  Stripe Connect). Pas de publicité ni de boutique intégrée.

## Tests

```bash
npm test
```

181 tests d'intégration (vrai serveur, base temporaire) couvrent :

- **Comptes** : inscription (âge, mot de passe, conditions, numéro de téléphone, code SMS), connexion,
  blocage après des essais ratés, mot de passe oublié, export des données, suppression du compte.
- **Contenus** : publication, sons, Duo, confidentialité (moi, amis, compte privé, fichiers des
  vidéos privées), fil « Pour toi » (compteurs tenus par la base, vidéo ancienne très aimée et
  abonnements parmi les candidates), Abonnements et Amis, « Pas intéressé », commentaires, recherche,
  Explorer, profil.
- **Compteurs** : J'aime, favoris, republications ; vues, partages et temps regardé impossibles à
  gonfler.
- **Social** : abonnements et blocages, messagerie (vidéos et photos réservées aux deux personnes,
  réactions, réponses, retrait pour tout le monde), flammes (paliers, réponse éclair, rallumage,
  rappel de 19 h), stories, notifications du téléphone, invitations et leurs pièces.
- **Groupes** : création, droits des admins, ajouts refusés (messages fermés, blocage), messages
  non lus et « Vu par tous », photos et vidéos réservées aux membres, notifications et sourdine,
  « écrit… », signalement, partage, compte supprimé (un autre membre devient admin) ; « Tout le
  monde » (chaque compte, en sourdine, impossible à quitter, texte seulement).
- **Fonctions d'AURUM** : Sujet du jour, l'Actu (flux, rubriques, adresses internes refusées), récap
  de l'année (bornes de Paris, comptes bloqués, image), aperçus des liens partagés, LIVE,
  portefeuille, studio.
- **Exploitation** : modération (masquage après 3 signalements et remise en ligne, commentaire
  replié, image repérée sur le téléphone, code par e-mail à l'inscription), tâche planifiée, ménage des fichiers jamais publiés, contenu de
  démonstration, adresses des pages, reprise d'une base AURUM, icônes du logo (même version
  partout, tailles exactes, plein cadre pour l'iPhone et Android).
- **Services gratuits**, face à des imitations de leurs API : Ably (jeton d'écoute seule, envois
  groupés, LIVE ; sans clé, rien ne change), Cloudflare R2 (signature, envoi direct par parties et
  reprise, vidéos des messages réservées, plafonds, panne et repli dans la base, déplacement des
  vidéos existantes), Cloudflare Realtime (relais partagé et jamais sur les pages publiques,
  diffusion, pannes et refus, plafond du mois ; sans réglages, LIVE comme avant).
- **Sécurité, téléphone** : en-têtes identiques sur Vercel et sur le serveur, écritures venues d'un
  autre site, adresses internes refusées (notifications), clé de la tâche planifiée ; bouton retour
  (fenêtres empilées, fermeture par la croix, navigation dans la foulée, envoi en cours) dans un faux
  navigateur dont l'historique se comporte comme le vrai ; accès à la caméra (question reposée ou
  retenue, étapes selon l'appareil, accès refusé ou caméra occupée).
- **Tout prêt d'avance** : conversation lue d'avance ni marquée comme lue ni privée de ses
  félicitations, puis lue à son ouverture ; réponses gardées servies une fois par écran, relues au
  serveur ensuite, oubliées quand une action les rend périmées (et seulement celles-là).
- **Page d'entrée** : vidéos montrées (avec une image, 5 au plus, une vidéo légère au milieu) et
  émoji choisi comme autocollant (drapeaux, teintes et familles compris ; jamais ©, ® ou ™).
- **Installer l'appli** : la bonne façon selon l'appareil (fenêtre du navigateur sur Android et
  ordinateur, guide Safari sur iPhone et iPad, iOS 26 compris, Chrome sur iPhone, Dock sur Mac,
  rouvrir depuis Instagram avec le lien à copier, rien sous Firefox), installation acceptée ou
  refusée, boutons cachés une fois l'appli installée.

## Architecture

```
server.js               Point d'entrée (Vercel ou serveur classique)
src/
  application.js        Application Express (sécurité, routes, fichiers statiques)
  db.js                 Schéma, migrations, reprise d'une base AURUM
  feed.js               Algorithme « Pour toi », Abonnements, Amis, centres d'intérêt
  social.js             Sérialisation, visibilité, notifications
  share.js, cards.js    Aperçus des liens partagés : balises de la page et images dessinées
  flames.js, subjects.js  Flammes des messages ; Sujet du jour (choix, Or du jour, rappels de 19 h)
  groups.js             Groupes de discussion et « Tout le monde » (membres, droits, envoi, lecture)
  recap.js              Récap de l'année (chiffres à l'heure de Paris, style de l'année)
  assets/fonts/         Polices des images d'aperçu (Inter, Bricolage Grotesque, Noto Sans Arabic)
  videos.js             Vidéos en morceaux de 1 Mo ou dans Cloudflare R2, lecture par plages d'octets
  r2.js                 Cloudflare R2 : adresses signées, envoi par parties
  ably.js               Temps réel par Ably sur Vercel (jetons d'écoute seule, envois groupés)
  cfrealtime.js         LIVE par Cloudflare Realtime : relais TURN, diffusion SFU, consommation
  emailCode.js          Code de confirmation par e-mail à l'inscription
  wallet.js, demo.js    Pièces et cadeaux ; contenu de démonstration
  journal.js            L'Actu : lecture sûre des flux (RSS, Atom, YouTube, podcasts), lecteurs intégrés
  routes/               API : auth, posts, comments, feed, discover, users, me, messages, groups,
                        notifications, live, wallet, studio, stories, recap, subjects, admin,
                        moderation, actu…
public/
  index.html, css/      Interface (application monopage, sans étape de compilation)
  js/components/        Fil vertical, lecteur, commentaires, partage, montage, envoi…
  js/prefetch.js        Écrans, photos et débuts de vidéos préparés d'avance (avec js/api.js)
  js/install.js         « Installer l'appli » : installation du navigateur, ou guide selon l'appareil
  js/ably.js            Réception instantanée par Ably (relecture régulière sinon)
  js/nsfw.js            Contrôle des photos et vidéos sur le téléphone avant l'envoi (NSFWJS)
  js/views/             Accueil, Explorer, recherche, profil, création, LIVE, messages…
  demo/                 Vidéos de démonstration générées (scripts/make-demo.js)
scripts/                Génération de la démo, ajout de la démo dans la base
test/                   Tests d'intégration de l'API
```

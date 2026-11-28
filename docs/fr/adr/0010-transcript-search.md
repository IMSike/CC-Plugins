# ADR 0010 — Rechercher dans la conversation : une vue du panneau de dx listant les occurrences, les réponses redessinées tant qu'elle est affichée

- **Statut** : accepté
- **Date** : 2026-11-28

## Contexte

Une longue conversation se parcourt mal à l'œil, et en plein écran elle est virtualisée : les lignes hors de l'écran ne sont pas dessinées, la recherche d'un terminal ne peut donc pas les atteindre. L'API des hooks de fonction offre, pièce par pièce, ce qu'une recherche demande :

- `$.session.messages()` lit la conversation enregistrée (les 4 096 lignes les plus récentes ; leur `uuid` seulement pour une lecture qui nomme `last` ou `after`) ;
- `$.ui.scroll({ to: { requestId } })` amène une ligne de la conversation à l'écran, mais seulement en réponse à une action de la personne (une touche, un appui) ; une ligne plus haute que la fenêtre montre son début, quel que soit `block`, comme le dit l'API, et, observé dans Claude Code 2.1.331, aucun point à l'intérieur d'une ligne n'est atteignable (`{ key }` est refusé dans la conversation : « no element of its own is drawn under that key ») ;
- `ui.render` sur `AssistantMessage` et `UserMessage` permet à un plugin de réécrire le texte que le moteur dessine, ou de dessiner la ligne lui-même, sans toucher au message enregistré ;
- `Markdown` ne prend pas de couleur (son seul prop de style est `dimColor`) ; un `Text` en prend une, mais ne dessine pas de Markdown.

Deux choses que l'API ne dit pas :

- **Quelle ligne dessine quel message.** Un message de plusieurs blocs (réflexion, puis texte) est dessiné en plusieurs lignes ; leurs `requestId` gardent les 24 premiers caractères (`8-4-4-4-`) de l'`uuid` enregistré et finissent autrement. Observé dans Claude Code 2.1.331, non documenté.
- **Ce que montre la vue focus.** Avec le réglage `viewMode` à `focus`, un tour montre le message de la personne et le dernier texte de la réponse seulement ; le texte écrit entre les appels d'outils n'est pas dessiné. Lu à l'écran et vérifié sur les lignes enregistrées d'une session, non documenté ; le réglage `viewMode` lui-même et sa valeur `focus` ne le sont pas non plus, observés dans Claude Code 2.1.331.

Options étudiées :

| Option | Pour | Contre |
|---|---|---|
| Une liste des occurrences seule, sans saut | Simple, API documentée seule | La réponse reste à trouver à l'œil |
| Saut au message, rien de marqué | API documentée seule | L'occurrence reste à trouver dans une longue réponse |
| Occurrences en gras (réécriture du Markdown) | Le dessin du moteur lui-même | Le gras se rate facilement ; rien ne distingue l'occurrence courante |
| **Gras partout, la ligne de l'occurrence courante dessinée en `Text` sur un fond coloré** | L'occurrence courante se voit tout de suite | Cette ligne montre ses marques Markdown brutes ; la réponse est dessinée en trois parties |

L'endroit où elle vit a été étudié aussi :

| Option | Pour | Contre |
|---|---|---|
| Un plugin séparé, `find`, le bandeau de dx lançant sa commande | S'installe seul | Une seconde lecture du Markdown à côté de celle des chemins cliquables de dx, chacune avec ses défauts ; deux plugins réécrivant les mêmes réponses, dans un ordre qu'aucun ne fixe ; le bouton du bandeau dépend de la découverte de la commande de l'autre plugin, et d'un `$.command.run` mis en file |
| **Une fonctionnalité de dx** | Une seule lecture du Markdown, un seul hook dessinant les réponses, les liens puis les marques ; la recherche est une vue du panneau de dx, avec son onglet, et le bandeau l'affiche lui-même | La recherche vient et part avec dx |

Une première version était le plugin séparé. Ses marques étaient écrites par des règles à elle, corrigées revue après revue sans jamais aboutir : les défauts venaient d'une seconde lecture du Markdown, faite à la main, et du fait de marquer partout où aucune règle ne l'interdisait.

## Décision

Une fonctionnalité de dx, avec une commande, `/find [motif]`, qui affiche la recherche dans le panneau latéral de dx : une vue de celui-ci (`Recherche`, le premier de ses onglets, avant les notes et les réglages) contenant un champ, des boutons et la liste des occurrences, la plus récente sélectionnée quand un motif est donné. La loupe du bandeau de dx affiche cette même vue, ou referme le panneau quand il l'affiche, tout de suite : aucune commande n'est lancée. Affichée, la recherche demande le clavier et qu'Échap referme le panneau, ce que seule une ouverture demande : le panneau est alors ouvert à nouveau, et une fois encore quand il quitte la recherche pour une autre vue. C'est son affichage qui démarre la recherche, quelle que soit la façon de l'afficher, y compris un onglet pressé sur une surface qui dessine des boutons.

- **Ce qui est cherché est ce qui est dessiné** : les réponses de Claude (et, avec **Dans : toute la conversation**, les messages de la personne), dans les 4 096 lignes les plus récentes ; en vue focus (`viewMode` lu par `$.settings.read`), seulement les lignes que cette vue dessine, selon la règle ci-dessus. Les appels d'outils et leur sortie ne sont pas cherchés.
- **Un saut** fait défiler la conversation jusqu'au message de l'occurrence (`block: 'center'`), redessine toutes les lignes (`$.ui.invalidate('ui.render')` : un défilement ne signale que les messages aux bords de l'écran, comme l'API le dit de `onScreen`, et le terminal a été vu ne redessiner que ceux-là) et, une fois la réponse de l'occurrence dessinée (une seconde au plus), défile de nouveau, sa hauteur ayant changé. Le clavier reste où il était (champ, bouton ou occurrence). Un défilement que le moteur refuse est signalé dans le panneau.
- **Tant que le panneau affiche la recherche**, les occurrences dans les réponses sont dessinées en gras : le texte remis au moteur est réécrit en Markdown, selon la règle ci-dessous. La réponse qui contient l'occurrence courante est dessinée en trois parties : le Markdown avant la ligne de l'occurrence par la ligne du moteur lui-même, cette ligne en `Text`, atténuée quand c'est du code, avec l'occurrence sur le fond `warning` du thème, et le Markdown après. Chaque partie est dessinée seule, hors de ce qui la contenait : un bloc de code coupé à cet endroit est fermé puis rouvert, et les lignes indentées sous un élément de liste resté au-dessus sont ramenées au bord gauche, pour que le code reste du code et le texte du texte. Un message de plusieurs blocs de texte, dessiné en autant de lignes, est coupé dans la ligne qui contient l'occurrence, et une réponse dessinée avec une partie masquée est coupée dans ce qu'elle dessine. Une ligne de résumé, ou une réponse dont la partie masquée contient des occurrences, est dessinée à partir du texte enregistré tant qu'elle contient l'occurrence courante, pour que l'occurrence dessinée soit celle choisie ; les autres lignes de résumé sont dessinées comme le moteur les dessine.
- **Une réponse plus haute que la fenêtre est coupée**, puisqu'un défilement en montre le début : de la partie avant la ligne de l'occurrence, seule la fin qui tient dans un tiers de l'écran est dessinée (la conversation comptée aussi large que l'écran moins le panneau ancré à côté, d'après les `bodyColumns` et `placement` du panneau), un bloc de code où elle commence rouvert, pour que la ligne soit à l'écran à l'arrivée du saut. Une ligne grisée `⋯ N lignes au-dessus · [afficher]` tient lieu du reste ; un appui dessus dessine la réponse entière jusqu'au saut suivant. Couper seulement le temps du saut, puis redessiner la réponse entière, a été essayé : la réponse scintille et le défilement retombe sur son début.
- **Une ligne est associée à son message** par son `requestId` : égal à l'`uuid` enregistré, ou de même longueur et partageant ses 24 premiers caractères.
- **Fermer le panneau** (sa croix, Échap, `/find` seul quand il affiche la recherche, la loupe du bandeau) retire toutes les marques ; le motif reste pour le prochain `/find`. Afficher une autre vue du panneau (les notes, les réglages, un terminal) les retire aussi, jusqu'à ce que la recherche soit affichée à nouveau. `/find` est déclaré `immediate`, si bien que tapé, il agit en plein tour.
- **Un seul hook dessine les réponses.** Les liens des chemins cliquables ([ADR 0009](0009-clickable-paths.md)) et les marques sont écrits par le même hook `AssistantMessage` : chaque occurrence est située dans le texte tel qu'enregistré, les liens sont faits, puis les marques sont écrites dans le texte avec ses liens (la cible d'un lien n'est jamais marquée). Les événements que le moteur n'accepte qu'une fois par plugin quand ils sont enregistrés sans filtre (`session.start`, `turn.start`, `turn.complete`) sont enregistrés par le module de dx, qui appelle chaque fonctionnalité.

### Ce qui est marqué

Une règle : **une occurrence n'est marquée que là où les marques sont sûres d'être dessinées comme une emphase, et rien d'autre de la réponse d'être dessiné autrement ; partout ailleurs elle est laissée telle qu'écrite.** Une occurrence non marquée reste trouvée, listée, atteinte par un saut, et colorée quand c'est la courante. La réponse est lue par le lecteur qu'utilisent les chemins cliquables (`shared/markdown`), qui distingue le texte simple du code, des liens, du HTML et des marques. Une occurrence est marquée quand :

- elle est du texte simple sur une seule ligne, contient une lettre ou un chiffre, et aucun des signes que lit Markdown (`*`, un `_` ailleurs qu'entre deux lettres, `~`, un accent grave, des crochets, `<`, `>`, une barre oblique inverse, `&`, le `|` d'un tableau), dans aucun mot dont Claude Code fait un lien (une URL, `www.`, une adresse e-mail, une issue GitHub écrite `owner/repo#12`) ;
- chacun de ses bords est à un blanc, ou contre une ponctuation où Markdown ne lit rien, ou entre deux lettres dans un paragraphe sans `*` ; un bord placé ailleurs est repoussé jusqu'au bout de son mot (`MAX` dans `MAX_HITS` marque le mot) ;
- dans le texte d'un lien, elle y est marquée quand ce texte est simple, sinon le lien est marqué en entier ;
- dans un texte déjà en gras ou en italique, elle prend l'autre emphase, écrite avec `_` (`**a _foo_**`, `*a __foo__*`), d'un bout de mot à un bout de mot.

Rien n'est marqué dans une réponse que Claude Code ne dessine pas en entier (au-delà de 100 000 caractères ou de 1 000 lignes) ou que le lecteur abandonne (imbriquée sur plus de 100 niveaux), ni dans les paragraphes où Claude Code a été vu lire le Markdown autrement que CommonMark, dans la version 2.1.332 (rien de cela n'est documenté) :

- une réponse sans aucun signe de Markdown est dessinée telle qu'écrite, sans être lue : les marques la font lire en entier, elle n'est donc marquée que si rien en elle (un échappement, une entité, une balise, l'indentation d'une ligne) ne serait alors dessiné autrement ;
- avant la lecture de l'emphase, un lien, une balise (de `<` au `>` suivant) et un accent grave jusqu'au suivant, d'une ligne à l'autre, sont mis de côté : un accent grave ou un `<` isolé change avec quoi s'apparient les `*` alentour ;
- un `*` qui n'ouvre ni ne ferme d'emphase, ou trois à la suite aux deux bouts d'un texte en gras (`***a* … *b***`), change l'appariement des `*` qui suivent ;
- un bloc HTML, et une ligne continuant un élément de liste ou une citation sans leur marque, finissent ailleurs que dans CommonMark ;
- une ligne ne contenant qu'une tabulation n'est pas vide ; une tabulation après la marque d'un élément de liste fait de son texte du code ;
- dans un élément de liste, l'espace devant un nombre suivi de `.` ou `)` est dessinée insécable (`see 2. foo`) : aucune marque sur ce nombre, en lui ni contre lui.

### Comment la règle est vérifiée

Par le dessin de Claude Code lui-même, pas par la lecture de ses règles : le moteur de rendu Markdown du Claude Code installé (2.1.332) est exécuté, sur la seule machine du mainteneur, sur chaque réponse avec et sans les marques, et les deux dessins sont comparés cellule par cellule : les mêmes caractères, les mêmes styles, l'emphase ajoutée sur les seules occurrences. La coupe est vérifiée de la même façon : ce qui est dessiné comme du code dans la réponse entière l'est aussi dans ses parties. Rien de Claude Code n'est copié dans le dépôt, et aucune conversation ne quitte la machine.

- des réponses générées (mots et signes Markdown mêlés au hasard, une douzaine de passes de 40 000 à 60 000 chacune) : aucune dessinée autrement une fois marquée ;
- 2 802 réponses réelles des sessions du mainteneur, 15 750 recherches, 351 578 occurrences : 83,3 % marquées, aucune dessinée autrement, aucune partie d'une réponse coupée ne passant du code au texte ou l'inverse.

Les cas rencontrés en chemin sont gardés comme tests, avec ce que le moteur de rendu a dessiné de chacun ; un test sans le moteur de rendu vérifie, sur des réponses générées, que les marques sont des paires de signes posées autour d'occurrences et rien d'autre.

## Conséquences

- Tout est dessin : la conversation enregistrée, et ce que le modèle relit, sont inchangés.
- La recherche vient avec dx et demande Claude Code 2.1.332, la version sur laquelle ses marques ont été vérifiées ; elle partage le seul panneau de dx avec les notes, les réglages et les terminaux, si bien qu'un seul d'entre eux s'affiche à la fois, et la loupe du bandeau est dessinée sauf réglage **Loupe de recherche** décoché.
- Une occurrence n'est pas marquée partout où la règle n'est pas sûre du dessin : dans le code, dans la cible d'un lien, dans un paragraphe que Claude Code peut lire autrement (ci-dessus). Elle est trouvée et atteinte quand même.
- Dans un paragraphe contenant un `*`, une occurrence qui coupe un mot est marquée avec le mot entier.
- Les défauts connus de la coupe, rencontrés dans des réponses générées seulement, dans aucune des réelles : coupée dans un bloc HTML, ou après une ligne continuant un élément de liste sans sa marque, une partie peut dessiner des lignes indentées comme du code ; une partie restée sans aucun signe de Markdown est dessinée telle qu'écrite, son code indenté non atténué.
- Les exceptions de la règle sont le comportement de Claude Code 2.1.332 : une version suivante peut dessiner autrement, ce que seule une nouvelle passe de la vérification dit. À refaire quand la version demandée change.
- La ligne de l'occurrence courante montre ses marques Markdown brutes (`**`, `` ` `` ; la puce d'une liste est perdue quand c'est la première ligne de l'élément) ; dans une réponse plus haute que la fenêtre, la partie au-dessus de l'occurrence courante est masquée tant que `[afficher]` n'est pas pressé, et une ligne repliée plus que compté peut encore pousser l'occurrence sous l'écran.
- La règle des identifiants et celle de la vue focus sont le comportement du moteur, pas sa promesse : si Claude Code les change, une occurrence peut être atteinte sans être marquée, ou listée sans être à l'écran. Que changer de vue en cours de session modifie `viewMode` aussitôt n'est pas confirmé.
- Au-delà de 4 096 lignes, les messages les plus anciens ne sont pas cherchés ; 500 occurrences au plus sont listées, les plus récentes (`500+`).
- Avec **toute la conversation**, les lignes enregistrées comme celles de la personne qu'elle n'a pas tapées (le texte d'un skill, la légende d'une image, une notification) sont cherchées aussi, mais pas marquées : seul ce que la personne a tapé est redessiné.
- À revoir si l'API donne à chaque ligne de la conversation son message enregistré, dit ce qu'une vue dessine, permet de défiler jusqu'à un point à l'intérieur d'une ligne, ou offre sa propre recherche.

# ADR 0015 — mop : la suppression à tort d'une ref s'annule, des fichiers ne partent que sous une forme fermée

- **Statut** : accepté
- **Date** : 2026-12-10

## Contexte

`mop` ([ADR 0013](0013-skills-for-every-agent.md)) nettoie un dépôt Git. Par défaut il supprime, sans question, ce dont il peut prouver que le contenu est gardé ailleurs (`safe`) ; avec `--older-than=N` il propose aussi ce qui serait perdu (`lossy`), et ne le supprime qu'après une confirmation. Tout le reste est conservé.

« Rien ne peut être perdu par défaut » n'avait pas de périmètre écrit. Des séries de revue ont cherché un état de dépôt où un passage par défaut perd quelque chose, et chacune a été fermée en apprenant à mop un endroit de plus où Git ou un outil garde du travail : les fichiers ignorés d'un worktree, ses refs propres, les dépôts de ses sous-modules, un fichier inconnu dans sa trace, des fichiers suivis masqués à `git status`. Neuf commits de correction ont suivi le premier, et la dernière série a encore trouvé deux pertes présentes depuis l'origine. Rien ne disait quel constat compte, ni quand une série est finie.

Les suppressions ne se valent pas :

- **Une ref** (une branche, un stash, une ref de suivi, un tag, une branche du serveur) nomme des commits. La supprimer n'efface aucun objet : Git les garde jusqu'à son prochain élagage de ce qui n'est plus accessible, lors d'un `git gc`, que mop ne lance jamais mais que Git démarre de lui-même après certaines commandes. Cet élagage n'épargne que les objets écrits depuis moins de deux semaines, quelle que soit la date de suppression de la ref (mesuré, Git 2.55 : un commit empaqueté vingt jours plus tôt disparaît au premier `git gc` qui suit sa branche). Jusque-là, le sha du commit suffit à faire revenir la ref.
- **Des fichiers** (le dossier d'un worktree et sa trace dans `.git/worktrees`, le dossier d'un outil dans `.git`, un dossier orphelin) sont perdus pour de bon.

Options étudiées :

| Option | Pour | Contre |
|---|---|---|
| Continuer : une revue de plus, une correction de plus | Rien à décider | Sans fin : les endroits où du travail peut se trouver ne forment pas une liste fermée |
| Les seuls garde-fous de Git (`git branch -d`, `git worktree remove` sans `--force`) | Très peu de code | `branch -d` refuse une branche fusionnée en squash, le cas courant ; `worktree remove` efface sans un mot les fichiers ignorés et les modifications masquées |
| Tout par une confirmation | Aucune suppression sans un humain | Une question à chaque passage ; les preuves doivent rester justes pour dire ce qui est perdu |
| Déplacer en quarantaine au lieu de supprimer | Toute erreur s'annule | Ajoute des fichiers, contre la première règle de mop ; rien pour le serveur ; une purge à gérer |
| Garder une ref de secours (`refs/mop/...`) sur le commit de chaque ref supprimée, purgée par un passage ultérieur | L'annulation tient quoi que fasse `git gc` | mop écrit dans le dépôt qu'il est là pour nettoyer, et le dépôt ne maigrit qu'après la purge |
| **Distinguer les refs des fichiers : la suppression d'une ref s'annule, des fichiers ne partent que sous une forme fermée** | Une erreur sur une ref se répare ; ce qui ne se répare jamais est décidé par une courte liste | Un worktree hors de la forme attend `--older-than` et une confirmation |

## Décision

**Périmètre.** mop protège le travail de la personne qui le lance, dans le dépôt où il est lancé, contre ses propres suppressions. Il fait confiance au plan écrit par `inventory.mjs` (un fichier du dossier temporaire du système, jamais modifié à la main) : ce qu'`apply.mjs` revérifie, c'est ce qui a pu changer depuis, pas un plan falsifié. Un changement fait entre cette dernière vérification et la suppression elle-même (des millisecondes) est hors périmètre.

Deux invariants, et rien d'autre, disent si mop est juste :

1. **Toute suppression d'une ref vient avec ce qui l'annule.** Le journal qu'imprime `apply.mjs` donne, pour chaque ref supprimée, avec ou sans question, son sha et la commande qui la remet, et le rapport du skill les reprend ; les refs d'un worktree supprimé (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`) et le HEAD d'un worktree dont le dossier a disparu sont des refs comme les autres ; celle qui nomme autre chose qu'un commit n'est jamais prouvée, et une ref symbolique, dont l'annulation n'est pas imprimée, fait conserver son worktree. mop n'élague jamais d'objets (`git gc`, `git reflog expire`, `git fetch --prune` lui sont interdits). Une ref n'est supprimée sans question que si ses commits sont prouvés dans une ref qui reste (ancêtre, commits équivalents, contenu absorbé, pull request fusionnée), et cette preuve est refaite juste avant.
2. **Des fichiers ne sont supprimés sans question que sous l'une de ces formes, et tout ce que mop ne reconnaît pas est conservé.**
   - Un worktree : sa branche ou son HEAD détaché est prouvé comme en 1 ; ses refs propres (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`) aussi ; `git status` est propre ; chaque fichier suivi présent a le contenu de son entrée d'index, comparé par hash, car une modification peut être masquée à `git status` (fichier marqué `--skip-worktree` ou `--assume-unchanged`, ou réécrit à taille et date égales) ; chaque fichier ignoré est d'une liste fixe de noms (`REGEN_DIRS`, `REGEN_FILE` : sorties de build, dossiers de dépendances, caches, journaux et fichiers temporaires, d'après leur nom à toute profondeur) ou identique, octet pour octet, au fichier de même chemin du worktree principal ; sa trace ne contient que les fichiers propres de Git ; il ne contient ni dépôt, ni worktree, ni sous-module ; rien n'y a bougé depuis 24 heures ni depuis l'inventaire.
   - La trace d'un worktree dont le dossier a disparu : ses commits sont prouvés comme en 1, elle ne contient que les fichiers propres de Git, et rien n'y a bougé depuis 24 heures.
   - Le cache d'un outil dans `.git`, d'une liste fixe (`CACHES`).

   Un dossier orphelin, tout autre dossier de `.git`, un worktree hors de la forme : jamais sans `--older-than` et une confirmation qui nomme ce qui est perdu.

**Un constat contre mop compte** quand il vient avec un dépôt, construit par des commandes Git ou par un outil qui existe, dans lequel :

- un passage supprime des fichiers hors des formes de l'invariant 2, ou des fichiers de ces formes dont le contenu n'est nulle part ailleurs et n'est pas de la liste de noms : **grave**, corrigé puis relu ;
- un passage supprime une ref sans imprimer ce qui l'annule, ou la commande imprimée ne la fait pas revenir : **grave** ;
- un passage par défaut supprime une ref dont aucune ref restante ne garde les commits, son annulation étant imprimée : **un défaut**, corrigé avec son test, sans nouvelle série de revue ;
- une confirmation ne nomme pas quelque chose qui est perdu : **un défaut**.

Un état que mop conserve alors qu'il aurait pu le supprimer n'est pas un constat. Un plan modifié à la main non plus, ni un outil qui écrit ses données sous un nom que Git emploie pour ses propres fichiers.

Une série de revue est finie quand elle n'apporte aucun constat grave.

## Conséquences

- Rien ne change à ce que mop supprime : les formes ci-dessus sont celles que les scripts appliquent depuis les dernières corrections. Ce qui change est la règle : un nouvel endroit où du travail peut se trouver n'est un constat que si un worktree qui le contient passe la forme.
- La preuve d'une ref n'a plus besoin d'être complète pour être livrable : une preuve fausse s'annule par une commande, tant que Git n'a pas élagué : l'annulation se lance à la lecture du rapport, pas des semaines plus tard. Cette limite est acceptée : mop ne crée rien dans le dépôt, donc rien n'y retient les commits pour lui, et une ref supprimée sur une preuve fausse reste un défaut, pas un constat grave. Le journal est imprimé une fois, sur la sortie standard, et le rapport le reprend : un passage dont le rapport est perdu avant d'être lu ne laisse les sha que dans la conversation.
- La copie octet pour octet d'un fichier ignoré reste dans la forme : c'est une preuve que le contenu existe ailleurs, refaite avant la suppression, et les worktrees des outils copient les fichiers `.env` du principal (mesuré : `plugins/sike/library/mop/references/findings.md`). Sans elle, presque aucun de ces worktrees ne partirait sans question.
- Un worktree avec un seul fichier ignoré qui lui est propre, ou une seule modification masquée, reste jusqu'à ce que `--older-than` dise à quel âge un travail est abandonné.
- À réexaminer si Git vient à garder du travail dans un nouvel endroit d'un worktree que ni `git status`, ni `git ls-files`, ni sa trace ne montrent.

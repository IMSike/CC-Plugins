# ADR 0013 — Des skills pour tous les agents : un plugin bibliothèque qui les installe au démarrage de chaque session

- **Statut** : accepté
- **Date** : 2026-12-05

## Contexte

Le mainteneur écrit des skills (`mop`, `toolsmith`, d'autres à venir) destinés à tous les agents qu'il utilise : Claude Code, mais aussi Codex, Cursor, Copilot, qui lisent les skills personnels dans `~/.agents/skills`. Claude Code les lit dans `~/.claude/skills` (ou `$CLAUDE_CONFIG_DIR/skills`). Ces skills lancent des scripts : Node, Git.

Le dossier `skills/` d'un plugin ne sert que Claude Code, sous le nom du plugin (`/sike:mop`) ; les autres agents ne le voient jamais. Les plugins du dépôt n'ont aucune dépendance à l'exécution ([ADR 0001](0001-function-hook-mods.md)), et un skill qui a besoin de Node en est une.

Options étudiées pour mettre les skills là où chaque agent les lit :

| Option | Pour | Contre |
|---|---|---|
| Les skills dans le `skills/` du plugin | Le mécanisme de Claude Code, mis à jour avec le plugin | Claude Code seul ; commandes préfixées (`/sike:mop`) |
| Un script d'installation que la personne lance | Simple | Une étape de plus, oubliée à chaque mise à jour ; hors de Claude Code |
| Un skill chargé d'installer les autres | Aucun code | Coûte des tokens à chaque exécution ; repose sur le modèle |
| **Un hook au `session.start` qui copie la bibliothèque dans `~/.agents/skills` et la lie depuis `~/.claude/skills`** | Tous les agents ; à jour au démarrage qui suit la mise à jour du plugin ; aucun token ; `/mop` comme un skill personnel | Écrit dans le dossier personnel ; la désinstallation laisse les copies |

Pour les prérequis : vérifiés quand le skill s'exécute (ses premières instructions lancent `node --version` : des tokens à chaque exécution, le modèle peut sauter l'étape) ou à l'installation (le hook lance `<commande> --version` : aucun token, un skill qui ne pourrait pas tourner n'est pas proposé).

## Décision

Un nouveau plugin, `sike` (IMSkills), dont les skills sont dans `library/<skill>/` (et non `skills/`, que Claude Code listerait aussi en `/sike:<skill>`). Chaque `SKILL.md` nomme ses prérequis dans son frontmatter : `metadata.requires: "node>=18 git>=2.40"`, des commandes avec une version minimale facultative.

Au `session.start`, en arrière-plan, sans retarder la session, et de nouveau à chaque `/sike`, pour chaque skill de la bibliothèque :

1. son nom, son frontmatter et ses prérequis sont lus ; chaque commande nommée est lancée une fois par installation avec `--version` (`$.process.run`, 10 s, depuis le dossier personnel, ou le dossier système sous Windows, jamais celui du projet), et un skill dont les prérequis manquent ou sont trop anciens n'est pas installé ;
2. il est copié dans `~/.agents/skills/<skill>` avec un marqueur `.sike.json` (propriétaire, skill, fichiers, empreinte SHA-256 des chemins, tailles et dates de modification des fichiers de la bibliothèque, aucun lu hormis `SKILL.md`) : un dossier sans ce marqueur (sauf s'il est vide ou ne contient que des brouillons de ce marqueur de plus d'une heure, ce que laisse une première copie tuée avant l'écriture de son marqueur : le skill y est installé, et `/sike retirer` ou la désactivation du skill le supprime, avec le lien qui y mène), un marqueur qui nomme un autre skill, ou un lien ou un fichier à la place de la copie (ou un marqueur ou un dossier de la copie devenu un lien) n'est jamais touché ; une copie dont l'empreinte correspond et dont tous les fichiers sont présents est laissée ; sinon le marqueur est écrit d'abord (par un brouillon qui lui est propre, renommé : deux sessions peuvent installer en même temps) avec une empreinte vide (une copie interrompue reste au plugin et est écrite en entier au passage suivant), puis les fichiers périmés supprimés (avec les dossiers qu'ils laissent vides), les fichiers copiés, et le marqueur complété ;
3. `~/.claude/skills/<skill>` (ou `$CLAUDE_CONFIG_DIR/skills/<skill>`) devient un lien vers la copie, si rien n'y est : une jonction sous Windows, créée par Windows PowerShell (`New-Item -ItemType Junction`, les chemins passés en variables d'environnement) puisque l'API ne crée pas de lien ; `ln -sn` ailleurs, qui ne suit pas un lien déjà là. Un chemin déjà pris par autre chose, y compris un lien qui ne mène nulle part, est laissé ; une fois créé, le chemin est vérifié être un lien vers la copie (un dossier apparu entre-temps est signalé comme conflit, et le lien que `ln` y a mis supprimé). Un `~` en tête de `CLAUDE_CONFIG_DIR` est le dossier personnel ; une valeur qui n'est pas un chemin absolu n'a pas de lien.

Un dossier de `~/.agents/skills` dont le marqueur nomme un skill que la bibliothèque n'a plus (retiré ou renommé) est supprimé, avec son lien.

Un toast dit ce qui a été installé ou mis à jour et les problèmes ; un problème déjà signalé (gardé dans `$.store`) ne l'est pas de nouveau. `/sike` donne l'état de chaque skill ; `/sike retirer` supprime les copies qui portent le marqueur du plugin et les liens qui y mènent, rien d'autre.

Ce plugin est l'exception à la règle « aucune dépendance à l'exécution » : ses **skills** peuvent avoir besoin d'outils (Node, Git), nommés dans `metadata.requires` et vérifiés à l'installation. Son **module de hooks** reste sans dépendance : par `$.process.run`, il ne lance que ce que le système fournit (Windows PowerShell, `mkdir`, `ln`) et le `--version` des prérequis, en lecture seule.

Tests : `claude plugin test` pour le module de hooks (logique pure, et installation sur un disque simulé), et `node --test plugins/sike/tests/*.test.mjs` pour la bibliothèque : la structure de chaque skill (nom, description, prérequis, fichiers nommés, encodage, aucun chemin ni adresse personnels, scripts que Node lit), et ses scripts de bout en bout dans des dossiers temporaires (pour toolsmith, l'échafaudage, l'import, la vérification et l'installation dans un dossier personnel propre au test ; pour mop, l'inventaire et les suppressions sur des dépôts de test ; pour sanitize-deps, ses scripts sur des projets de test, contre un faux registre npm en boucle locale ; pour ask-user, sa ligne de commande et le serveur qu'elle lance, en boucle locale, sans navigateur). Node les exécute (22.18 ou plus récent, pour le retrait des types qui leur permet d'importer `skill.ts`) ; la CI les exécute.

## Conséquences

- Un seul plugin pour tous les skills, installé une fois ; un nouveau skill est un dossier dans `library/`, avec ses tests.
- Le plugin écrit dans le dossier personnel à chaque démarrage, seulement là où la place est à lui (marqueur, lien vers sa copie) ; la documentation le dit, et comment le désactiver.
- Désinstaller le plugin laisse les copies et les liens, toujours utilisables mais jamais mis à jour : Claude Code ne donne à un plugin aucun hook à la désinstallation. `/sike retirer`, lancé avant, les supprime.
- Une modification qu'une personne fait dans une copie reste jusqu'à ce que le plugin mette ce skill à jour.
- Les skills se choisissent un par un dans `/config` : le `userConfig` du manifeste a un champ booléen par skill, à son nom (tirets changés en soulignés, une clé ne pouvant contenir de tiret : `sanitize_deps`), activé par défaut. Un skill désactivé n'est ni vérifié ni installé, et la copie et le lien du plugin pour lui sont supprimés. Options étudiées : un champ par skill (retenu : rien à taper, un test vérifie que chaque skill de la bibliothèque a son champ et chaque champ un skill), un seul champ texte listant les skills à écarter (générique, mais une faute de frappe passe inaperçue), ou `/sike retirer <skill>` gardé dans le store du plugin (invisible dans `/config`, gardé sur une seule machine). Un changement s'applique au démarrage de la session suivante ou au prochain `/sike`.
- À réexaminer si Claude Code se met à lire `~/.agents/skills`, ou offre aux plugins un moyen de donner leurs skills aux autres agents.

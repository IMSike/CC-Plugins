# Documentation

[English](../en/README.md) · **Français**

## Plugins

| Page | Contenu |
|---|---|
| [dx](plugins/dx.md) | Bandeau d'état : modèle, effort, répertoire, jauges de contexte et de limites d'utilisation ; sous-agents et tâches en arrière-plan ; panneaux de notes et de réglages ; sous Windows, réparation du presse-papiers pour le Bureau à distance et, dans herdr, chemins cliquables ; recherche dans la conversation |
| [unattended](plugins/unattended.md) | En mode bypass, les commandes shell que Claude Code soumettrait encore à une personne refusées avec sa propre raison, pour qu'aucune réponse ne soit attendue ; un journal des refus |
| [sike](plugins/sike.md) | IMSkills : les skills `mop`, `toolsmith`, `sanitize-deps`, `ask-user` et `altitude`, installés au démarrage de chaque session pour tous les agents (`~/.agents/skills`, liés depuis `~/.claude/skills`), prérequis vérifiés ; `/sike` et `/sike retirer` |

## Contribuer

| Page | Contenu |
|---|---|
| [Ajouter un plugin](adding-plugins.md) | Arborescence, manifeste, module de hooks, état, tests, entrée de marketplace |
| [Décisions d'architecture](adr/) | [0001](adr/0001-function-hook-mods.md) plugins en mods à hooks de fonction · [0002](adr/0002-plugin-versions.md) versions des plugins · [0003](adr/0003-system-process-list.md) tâches en arrière-plan et liste des processus · [0004](adr/0004-settings-and-notes.md) réglages et notes · [0005](adr/0005-panel-presses.md) éléments cliquables du panneau latéral · [0006](adr/0006-system-clipboard.md) coller dans une note depuis le presse-papiers du système · [0007](adr/0007-configuration-folder.md) ouvrir le dossier de configuration de Claude Code · [0008](adr/0008-remote-desktop-clipboard.md) copies pour le Bureau à distance · [0009](adr/0009-clickable-paths.md) chemins cliquables dans herdr · [0010](adr/0010-transcript-search.md) rechercher dans la conversation · [0011](adr/0011-unattended-shell-asks.md) refuser les questions shell du mode bypass · [0012](adr/0012-foreground-bang-commands.md) suivre les commandes `!` · [0013](adr/0013-skills-for-every-agent.md) des skills pour tous les agents · [0014](adr/0014-lockfile-gate-scope.md) ce que contrôle la barrière du lockfile de sanitize-deps · [0015](adr/0015-mop-what-may-be-lost.md) ce que mop peut perdre · [0016](adr/0016-ask-user-local-server.md) le serveur local d'ask-user |

Voir aussi le [guide de contribution](../../CONTRIBUTING.fr.md).

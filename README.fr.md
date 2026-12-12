# CC-Plugins

[English](README.md) · **Français**

Une marketplace de plugins [Claude Code](https://code.claude.com) : les plugins qu'[OS-Setup](https://github.com/IMSike/OS-Setup) propose d'installer, utilisables aussi seuls.

> **Statut : début du projet.** Les plugins sont des mods à hooks de fonction, une API de Claude Code en accès anticipé : ils demandent Claude Code 2.1.332 ou plus récent (2.1.337 pour `sike`). Les textes affichés sont en français pour l'instant.

## Plugins

| Plugin | Contenu |
|---|---|
| [`dx`](docs/fr/plugins/dx.md) | Confort de développement : un bandeau d'état au-dessus du prompt avec le modèle, l'effort, le répertoire courant, et des jauges pour le contexte et les limites d'utilisation sur 5 heures et 7 jours, colorées selon leur niveau ; une icône par sous-agent et par tâche en arrière-plan, à un clic de sa conversation ou de sa sortie ; la durée du tour ; des panneaux de notes personnelles et de réglages ; sous Windows, une réparation du presse-papiers pour coller dans le Bureau à distance et, dans herdr, des chemins cliquables dans les réponses de Claude ; une recherche dans la conversation comme ctrl+f : `/find` liste, dans le panneau latéral de dx, les occurrences d'un motif dans les réponses de Claude, va à chacune et la surligne dans la conversation |
| [`unattended`](docs/fr/plugins/unattended.md) | Les sessions que personne ne surveille : en mode bypass, les commandes shell que Claude Code soumettrait encore à une personne (une suppression qu'il ne peut pas vérifier, une commande qu'il ne sait pas lire, une règle `ask`…) sont refusées avec la raison donnée par Claude Code, pour qu'un sous-agent en arrière-plan ou une session autonome n'attende jamais de réponse ; il n'autorise jamais rien, ne fait rien hors du mode bypass, et tient un journal de ses refus |
| [`sike`](docs/fr/plugins/sike.md) | IMSkills, des skills pour tous les agents : `mop` fait le ménage dans un dépôt Git de ce qui est déjà intégré (branches, worktrees, stashes), `toolsmith` donne aux agents un accès en ligne de commande à un outil externe plutôt que par un serveur MCP, `sanitize-deps` met à jour les dépendances npm/pnpm preuves à l'appui (cooldown, vérifications du registre, majeures tentées une à une), `ask-user` vous pose ses questions dans une page HTML locale dont l'agent lit les réponses en résumé, `altitude` remonte d'une tâche au résultat qu'elle sert et propose trois niveaux d'ambition, jusqu'au mécanisme durable, avant de rien construire ; au démarrage de chaque session, ils sont copiés dans `~/.agents/skills` (Codex, Cursor, Copilot…) et liés depuis `~/.claude/skills`, mis à jour avec le plugin, et écartés quand leurs prérequis (Node, Git) manquent |

## Installation

Dans une session Claude Code :

```text
/plugin marketplace add IMSike/CC-Plugins
/plugin install dx@cc-plugins
/plugin install unattended@cc-plugins
/plugin install sike@cc-plugins
```

Ou depuis un shell :

```sh
claude plugin marketplace add IMSike/CC-Plugins
claude plugin install dx@cc-plugins
claude plugin install unattended@cc-plugins
claude plugin install sike@cc-plugins
```

Mises à jour : `/plugin marketplace update cc-plugins`, ou activer la mise à jour automatique de la marketplace sous **Marketplaces** dans `/plugin`.

## Documentation

| | |
|---|---|
| [Plugins](docs/fr/README.md) | Ce que chaque plugin affiche ou fait, implications, comment le désactiver |
| [Ajouter un plugin](docs/fr/adding-plugins.md) | Arborescence, manifeste, module de hooks, tests |
| [Décisions d'architecture](docs/fr/adr/) | Pourquoi des mods, pourquoi pas de version de plugin, pourquoi lire la liste des processus, pourquoi garder réglages et notes dans le store du plugin, pourquoi les éléments cliquables du panneau sont dessinés par un Client, pourquoi une note colle le presse-papiers du système avec un bouton, pourquoi le panneau des réglages ouvre le dossier de configuration de Claude Code dans l'Explorateur de fichiers, pourquoi le presse-papiers est réécrit après une copie pour le Bureau à distance, pourquoi les chemins cliquables sont faits par dx et ouverts par un plugin herdr, comment la conversation est cherchée et ses occurrences surlignées, pourquoi unattended refuse au `tool.check` les questions shell du mode bypass, comment dx suit les commandes `!` d'après ce que Claude Code en montre, pourquoi sike installe ses skills pour tous les agents au démarrage de chaque session, ce que sanitize-deps contrôle d'un lockfile et ce qu'il laisse à l'installation figée, ce que mop peut supprimer sans question et quel constat contre lui compte, pourquoi ask-user lance un serveur local par questionnaire et ce qui peut l'atteindre |

## Contribuer

Voir [CONTRIBUTING.fr.md](CONTRIBUTING.fr.md) : conventions, messages de commit, tests.

## Licence

[MIT](LICENSE)

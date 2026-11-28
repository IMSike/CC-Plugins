# CC-Plugins

[English](README.md) · **Français**

Une marketplace de plugins [Claude Code](https://code.claude.com) : les plugins qu'[OS-Setup](https://github.com/IMSike/OS-Setup) propose d'installer, utilisables aussi seuls.

> **Statut : début du projet.** Les plugins sont des mods à hooks de fonction, une API de Claude Code en accès anticipé : ils demandent Claude Code 2.1.332 ou plus récent. Les textes affichés sont en français pour l'instant.

## Plugins

| Plugin | Contenu |
|---|---|
| [`dx`](docs/fr/plugins/dx.md) | Confort de développement : un bandeau d'état au-dessus du prompt avec le modèle, l'effort, le répertoire courant, et des jauges pour le contexte et les limites d'utilisation sur 5 heures et 7 jours, colorées selon leur niveau ; une icône par sous-agent et par tâche en arrière-plan, à un clic de sa conversation ou de sa sortie ; la durée du tour ; des panneaux de notes personnelles et de réglages ; sous Windows, une réparation du presse-papiers pour coller dans le Bureau à distance et, dans herdr, des chemins cliquables dans les réponses de Claude ; une recherche dans la conversation comme ctrl+f : `/find` liste, dans le panneau latéral de dx, les occurrences d'un motif dans les réponses de Claude, va à chacune et la surligne dans la conversation |

## Installation

Dans une session Claude Code :

```text
/plugin marketplace add IMSike/CC-Plugins
/plugin install dx@cc-plugins
```

Ou depuis un shell :

```sh
claude plugin marketplace add IMSike/CC-Plugins
claude plugin install dx@cc-plugins
```

Mises à jour : `/plugin marketplace update cc-plugins`, ou activer la mise à jour automatique de la marketplace sous **Marketplaces** dans `/plugin`.

## Documentation

| | |
|---|---|
| [Plugins](docs/fr/README.md) | Ce que chaque plugin affiche ou fait, implications, comment le désactiver |
| [Ajouter un plugin](docs/fr/adding-plugins.md) | Arborescence, manifeste, module de hooks, tests |
| [Décisions d'architecture](docs/fr/adr/) | Pourquoi des mods, pourquoi pas de version de plugin, pourquoi lire la liste des processus, pourquoi garder réglages et notes dans le store du plugin, pourquoi les éléments cliquables du panneau sont dessinés par un Client, pourquoi une note colle le presse-papiers du système avec un bouton, pourquoi le panneau des réglages ouvre le dossier de configuration de Claude Code dans l'Explorateur de fichiers, pourquoi le presse-papiers est réécrit après une copie pour le Bureau à distance, pourquoi les chemins cliquables sont faits par dx et ouverts par un plugin herdr, comment la conversation est cherchée et ses occurrences surlignées |

## Contribuer

Voir [CONTRIBUTING.fr.md](CONTRIBUTING.fr.md) : conventions, messages de commit, tests.

## Licence

[MIT](LICENSE)

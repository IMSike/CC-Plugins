# Ajouter un plugin

[English](../en/adding-plugins.md) · **Français**

Un plugin de cette marketplace est un mod à hooks de fonction ([ADR 0001](adr/0001-function-hook-mods.md)) : un dossier sous `plugins/`, listé dans `.claude-plugin/marketplace.json`.

## Arborescence

```text
plugins/<nom>/
├── .claude-plugin/
│   └── plugin.json          manifeste
├── hooks/
│   ├── hooks.json           { "modules": ["./register.ts"] }
│   ├── register.ts          le module de hooks : appelle la fonction d'enregistrement de chaque fonctionnalité, porte session.start, turn.start et turn.complete
│   ├── <fonctionnalité>/
│   │   ├── <fonctionnalité>.tsx   les hooks de la fonctionnalité, ses fonctions d'enregistrement et de démarrage
│   │   ├── <partie>.tsx     un module Client, dessiné sur le fil de la surface elle-même (<Client module="./<partie>.tsx">)
│   │   ├── <logique>.ts     sa logique pure, sans $
│   │   ├── <module>.ts      un autre module de ses hooks, qui peut utiliser $
│   │   └── *.test.ts(x)     ses tests
│   └── shared/              modules qui n'appartiennent à aucune fonctionnalité en particulier (modules Client compris), avec leurs tests
│       └── testing.ts       ce que les tests partagent, importé par les seuls *.test.ts(x)
├── types/
│   └── index.d.ts           contrat : les valeurs gardées dans $.state
├── tsconfig.json            vérification des types avec les déclarations du moteur
└── README.md                résumé court, qui renvoie à docs/{en,fr}/plugins/<nom>.md
```

Un plugin a **un seul** module de hooks : une nouvelle fonctionnalité est un dossier sous `hooks/`, qui enregistre ses propres hooks et dont `register.ts` appelle la fonction d'enregistrement, pas un nouveau plugin. Le moteur n'accepte qu'un hook par événement sans filtre dans tout le plugin : les hooks des événements auxquels plusieurs fonctionnalités répondent, comme `session.start`, `turn.start` et `turn.complete`, sont dans `register.ts`, qui appelle une fonction de démarrage par fonctionnalité (dans dx `startSettings`, `startNotes`, `startActivity`, `startStatusline`, `startRdp`, `startPaths`, `startFind`) dans un ordre écrit et expliqué là ; chaque fonctionnalité y fait son propre chargement et lance ses propres horloges. Une fonctionnalité peut appeler les fonctions qu'exporte une autre : dans dx, le bandeau ouvre les panneaux de notes et de réglages, ces panneaux dessinent la ligne d'onglets de l'activité, et le seul hook qui dessine une réponse, celui de la recherche, appelle la fonction des chemins cliquables pour ses liens. Une fonctionnalité peut répartir ses hooks sur plusieurs modules qui utilisent `$` (dans dx, le chargement des notes et l'estimation de la taille du store, `notes-load.ts` et `store-size.ts`), à côté de sa logique pure. Un module qui n'appartient à aucune fonctionnalité en particulier va dans `hooks/shared/`, y compris un module Client que dessinent plusieurs fonctionnalités (`shared/press.tsx` dans dx) ; un module d'une seule fonctionnalité reste dans son dossier. Un module que seuls les tests importent (`shared/testing.ts` dans dx) n'est jamais importé par le module de hooks. Un nouveau plugin correspond à un thème distinct qu'on installerait séparément.

## Manifeste

`plugin.json` contient `name` (l'identifiant d'installation, identique à celui de l'entrée de marketplace), `description`, `author`, `homepage` (sa page de documentation), `repository`, `license`, `keywords` et, quand le plugin garde des valeurs dans `$.state`, `types`. **Pas de `version`** ([ADR 0002](adr/0002-plugin-versions.md)).

## Module de hooks

- `export const register: Register = on => { ... }`, le type importé de `'claude-code'`.
- Chaque hook est `($, e, next)` : renvoyer `next(e)` quand il n'y a rien à ajouter. Un événement en flux (`turn.step`) prend un générateur asynchrone : `async function* ($, e, next) { return yield* next(e) }`.
- `$` n'est passé qu'à des fonctions déclarées au niveau supérieur d'un fichier (ou importées) : `claude plugin validate` refuse une fermeture qui le reçoit.
- Ni DOM, ni Node : la session, les réglages, l'environnement, l'horloge passent par `$`. Un chemin n'est jamais écrit en dur : il est lu (`$.session.cwd()`, `$.env.get('USERPROFILE')`).
- Les valeurs lues par un dessin sont des atomes de `$.state` (`atom`, `read`, `update`), déclarés dans `types/index.d.ts` sous le nom du plugin, avec une étiquette `shape` changée dès que leurs champs changent.

L'API complète (événements, noms de `$`, propriétés des éléments) est le fichier de déclarations que le moteur écrit dans `plugins/<nom>/.claude-plugin/types/` quand il charge le plugin depuis le disque (ignoré par Git).

## Tests

```sh
claude plugin validate plugins/<nom>    # manifeste, module de hooks, contrat
claude plugin test plugins/<nom>        # *.test.ts(x), avec le moteur simulé en dessous
claude --plugin-dir plugins/<nom>       # l'essayer dans une vraie session, rechargé à chaque enregistrement
```

Un test monte ce que le plugin dessine sur la surface qu'il nomme (`$.ui.mount`) et répond lui-même aux appels au moteur (`on('session.usage', () => ({ value: ... }))`, `mock.clock`, `mock.env`).

Ce que le moteur n'exécute pas, comme les skills de `sike` et leurs scripts, se teste avec Node dans `plugins/<nom>/tests/*.test.mjs` : `node --test "plugins/<nom>/tests/*.test.mjs"` (Node 22.18 ou plus récent, qui retire les types d'un module `.ts` qu'importent ces tests). La CI les exécute pour chaque plugin qui en a, avec pnpm installé : les tests de `sanitize-deps` qui vérifient que pnpm fait ce que le skill attend de lui ([ADR 0014](adr/0014-lockfile-gate-scope.md)) sont sautés là où pnpm manque.

## Un skill dans sike

Un skill pour tous les agents est un dossier `plugins/sike/library/<skill>/` ([ADR 0013](adr/0013-skills-for-every-agent.md)), pas un nouveau plugin : son `SKILL.md` nomme ses prérequis dans le frontmatter (`metadata:` puis `requires: "node>=18 git>=2.40"`), ses scripts vont dans `scripts/`, son interrupteur dans `/config` est un champ à son nom dans le `userConfig` du manifeste, tirets changés en soulignés (`sanitize_deps`) (`"type": "boolean"`, `"title": "Skill <skill>"`, une description, `"default": true`), et `plugins/sike/tests/skills.test.mjs` vérifie sa structure sans rien changer. Ses scripts ont leur propre `plugins/sike/tests/<skill>.test.mjs`, qui travaille dans des dossiers temporaires seulement, jamais dans le dossier personnel de la personne ni sur le réseau. Nommez le skill partout où la liste se répète : `docs/{en,fr}/plugins/sike.md` (sa ligne, et celle de `/config`), `plugins/sike/README.md`, les lignes de `sike` dans `README.md`, `README.fr.md` et `docs/{en,fr}/README.md`, et les descriptions de `plugins/sike/.claude-plugin/plugin.json` et `.claude-plugin/marketplace.json`.

## Entrée de marketplace et documentation

1. Ajouter l'entrée dans `.claude-plugin/marketplace.json` : `name`, `source` (`./plugins/<nom>`), `description`, `category`.
2. Écrire `docs/en/plugins/<nom>.md` et `docs/fr/plugins/<nom>.md` : chaque fonctionnalité, ce qu'elle affiche ou fait, ses implications, comment la désactiver.
3. Ajouter le plugin aux tableaux de `README.md`, `README.fr.md` et `docs/{en,fr}/README.md`.
4. `claude plugin validate .` passe.

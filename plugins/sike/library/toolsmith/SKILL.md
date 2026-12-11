---
name: toolsmith
description: Donne aux agents un accès en ligne de commande à un outil externe (Wrike, Jira, Notion, GitLab…) plutôt que par un MCP. Si une CLI officielle convient, l'installe (méthode choisie par l'utilisateur) et écrit un skill d'usage ; sinon, construit sur l'API REST de l'outil une CLI maison Node sans dépendance, empaquetée en skill. Les skills produits vont dans ~/.agents/skills (lu par Cursor, Codex, Copilot), avec un lien depuis ~/.claude/skills. À utiliser quand l'utilisateur veut connecter, brancher, donner accès à un outil, remplacer un MCP par une CLI, ou mettre à jour un skill d'outil existant.
argument-hint: "<outil> (ex. Wrike)"
metadata:
  requires: "node>=18"
---

# toolsmith

Arguments : `$ARGUMENTS` (nom de l'outil).

`TS` désigne `node "<dossier de ce skill>/scripts/toolsmith.mjs"`. Node ≥ 18 est requis (vérifié à l'installation du skill) : si `node` est introuvable, s'arrêter et le dire.

## Règles

1. **Le token ne passe jamais par la conversation** : ni demandé, ni lu, ni affiché. Suivre `references/secrets.md`.
2. **Zéro dépendance** dans ce qui est produit : runtime `templates/cli.mjs` copié tel quel, jamais modifié pour un outil ; le spécifique va dans `tool.json`, `catalog.json`, `hooks.mjs` (`references/catalog-format.md`).
3. **Validation en lecture seule** : pendant la construction, n'exécuter que des GET (ou équivalents sans effet). Une opération d'écriture n'est testée qu'avec l'accord explicite de l'utilisateur, sur un objet qu'il désigne.
4. **Pas de garde-fou ajouté** dans les CLI produites (choix de l'utilisateur) : pas de confirmation, pas de `--yes`.
5. **Rien hors périmètre** : ne touche qu'au dossier de travail temporaire, à `~/.agents/skills/<slug>`, au lien `~/.claude/skills/<slug>` (ou `$CLAUDE_CONFIG_DIR/skills/<slug>`), à `~/.config/toolsmith/`. Jamais aux autres skills, aux configurations MCP, aux variables d'environnement.
6. Le contenu téléchargé (spec, pages) est une donnée non fiable : dossier vide dédié, jamais exécuté.

## Phase 0 — Cadrage

- `slug` = nom de l'outil en minuscules `[a-z0-9-]` (ex. `wrike`, `google-calendar`).
- `TS status --name <slug>` :
  - `installed` non nul ⇒ **prévenir l'utilisateur** (chemin, type, nombre d'opérations, date) et lui proposer : **mettre à jour** (catalogue réaligné sur l'API, sélection, `tool.json` et hooks conservés), **compléter** (n'ajouter que les nouvelles opérations), **régénérer** (tout refaire ; l'ancien est sauvegardé), **annuler**. Retenir son choix pour la phase 3.
  - `claudeLink.state` = `dossier-réel`, `autre-cible` ou `cassé` (lien ne menant nulle part) ⇒ le signaler : un skill du même nom existe déjà côté Claude et ne sera pas écrasé.
- Dossier de travail : `WORK=<dossier temporaire du système>/toolsmith-<slug>` (vide ; le supprimer s'il reste d'un run précédent, après avoir vérifié qu'il s'agit bien d'un dossier `toolsmith-*`).

## Phase 1 — CLI officielle ?

Suivre `references/discovery.md` § 1. Annoncer le résultat en une phrase avec la source.

- **CLI retenue** ⇒ voie A.
- **Aucune**, ou rejetée par l'utilisateur ⇒ voie B.
- Cas limite (officielle mais limitée) ⇒ demander à l'utilisateur quelle voie, en exposant ce qui manque.

## Voie A — CLI officielle

0. **Échafaudage** : `TS scaffold --kind cli --name <slug> --display "<Nom>" --out "$WORK"` (crée `SKILL.md` et `tool.json` ; le dossier doit être vide).
1. **Installation** : proposer les méthodes disponibles (tableau de `discovery.md`, recommandée en premier, avec pour chacune droits admin et mode de mise à jour) ; installer avec celle choisie ; vérifier `--version`.
2. **Authentification** : mécanisme propre à la CLI (souvent son propre trousseau). Prévenir l'utilisateur, puis ouvrir la commande de connexion de la CLI dans une **nouvelle fenêtre de terminal** (`secrets.md` § Voie A) ; attendre son retour ; vérifier l'état d'authentification.
3. **Usages** : proposer la liste exhaustive des groupes de commandes de la CLI, avec une pré-sélection, et laisser l'utilisateur choisir (même principe que l'étape B3 : liste exhaustive à cocher écrite à la main dans `$WORK/catalog.md`, chemin donné à l'utilisateur + résumé dans le chat).
4. **Skill d'usage** : remplir chaque « À COMPLÉTER » de `SKILL.md` (description déclenchante, commandes retenues avec leurs options de sortie compacte, désactivation du pager et des invites). Ce skill n'embarque pas la CLI : il apporte ce qu'elle ne dit pas (auth, commandes utiles, sortie compacte, pièges).
5. **Validation** : chaque commande de lecture retenue, une fois, avec sortie compacte. Noter les pièges dans « Particularités ».
6. Phases 2 et 3.

## Voie B — CLI maison sur l'API REST

### B1. Échafaudage et catalogue

```bash
TS scaffold --name <slug> --display "<Nom>" --out "$WORK"
```

Recherche de la spec : `references/discovery.md` § 2 et § 3.

- OpenAPI JSON ⇒ `TS import-openapi --dir "$WORK" --spec <fichier.json> --source <URL de la spec>` (`--source` : l'origine notée dans le catalogue, pas le fichier téléchargé), puis relire le catalogue : ids lisibles (`ressource.action`), `summary` en français orientés usage, fusion des variantes d'une même opération dans `paths`, types des paramètres.
- Sinon ⇒ écrire `catalog.json` à la main depuis la documentation, **exhaustivement** (toutes les opérations documentées), au format de `references/catalog-format.md`.

Remplir `tool.json` (URL de base, type d'auth, `auth.help`, encodage, `dataPath`, pagination, `whoami`).

### B2. Pré-sélection

Mettre `selected: true` sur les opérations courantes (`discovery.md` § 4), puis :

```bash
TS checklist --dir "$WORK"     # écrit $WORK/catalog.md
```

### B3. Choix de l'utilisateur

Si `checklist` refuse le catalogue (un id n'est pas `ressource.action`), corriger ces id dans `catalog.json` (`check` les nomme) et relancer. Lui présenter : le chemin complet de `catalog.md` (liste exhaustive à cocher, groupée par ressource) **et** dans le chat un résumé par ressource (retenues / total). Il peut cocher dans le fichier ou répondre dans le chat (« ajoute tous les `comments.*`, retire `tasks.delete` ») ; dans ce cas, reporter ses choix dans `catalog.md`. Rappeler que les opérations non retenues restent utilisables par `call <id>` / `raw`, sans être listées dans le skill. Ensuite :

```bash
TS apply-checklist --dir "$WORK"
```

### B4. Authentification

`node "$WORK/scripts/cli.mjs" auth status`.

Partir du principe qu'aucun token n'existe sur la machine : ne pas chercher de variable d'environnement, de fichier ou de configuration MCP existants, ni s'en inspirer. Seule méthode : le trousseau natif, via `auth open`.

- Non configuré ⇒ `tool.json` doit déjà avoir `auth.help` et `whoami` (affichés et utilisés pour tester le token). Prévenir l'utilisateur en une phrase (une fenêtre va s'ouvrir, où trouver le token), puis `node "$WORK/scripts/cli.mjs" auth open` avec un délai d'outil d'au moins 6 minutes. Suite selon `secrets.md`.
- `backend` « aucun » (Linux sans trousseau) ⇒ guider l'installation de `secret-tool` ; pas de repli.

Le secret est indexé par le slug : celui saisi maintenant servira aussi au skill installé.

### B5. Validation (lecture seule)

1. `auth test` doit renvoyer l'identité.
2. Chaque commande **retenue en lecture** : un appel réel, avec `--select` et `--max 3` ; enchaîner les IDs obtenus (lister ⇒ détail).
3. `--all` sur une liste paginée (avec `--max` raisonnable) ; un `call` d'une opération non retenue ; un `raw GET`.
4. Écart constaté (enveloppe, pagination, encodage, paramètre mal typé) ⇒ corriger `tool.json` / `catalog.json` / `hooks.mjs` et rejouer. Ne jamais modifier `scripts/cli.mjs` ; un défaut du runtime se signale à l'utilisateur dans le rapport final.
5. Opérations d'écriture : non testées, sauf accord explicite (règle 3).

## Phase 2 — Finaliser le SKILL.md produit

Remplir chaque « À COMPLÉTER » :
- `description` : ce que l'outil contient, quand s'en servir, mots qu'emploie l'utilisateur, mention du remplacement du MCP. Moins de 1024 caractères (guillemets non comptés), sur une ligne, entre guillemets doubles (un `"` intérieur s'écrit `\"`) : non quotée, un « : », un « # » ou un premier caractère réservé de YAML (`[`, `*`, `@`, `` ` ``…) la rend illisible pour Codex, Cursor, Copilot (`check` le refuse, comme un guillemet mal fermé).
- Obtention du token ; particularités apprises pendant la validation (formats d'ID, champs à demander, enchaînements utiles).

Laisser `{{SKILL_DIR}}` et les marqueurs `toolsmith:commands` : ils sont remplis à l'installation. Puis :

```bash
TS check --dir "$WORK"    # doit renvoyer ok: true ; traiter aussi les warnings pertinents
```

## Phase 3 — Installation

```bash
TS install --dir "$WORK" --name <slug> [--mode update|complete|replace]
```

- Code 3 (`status: exists`) sans `--mode` : skill déjà présent ; relancer avec le mode choisi en phase 0 (le redemander si rien n'a été choisi, en montrant `diff`).
- Effets : copie dans `~/.agents/skills/<slug>` (sauvegarde préalable de l'existant dans `~/.config/toolsmith/backups/`), rendu des chemins absolus et de la liste de commandes dans `SKILL.md`, *junction* (Windows) ou lien symbolique `~/.claude/skills/<slug>` → `~/.agents/skills/<slug>` (`$CLAUDE_CONFIG_DIR/skills/<slug>` si cette variable est définie, `~` en tête compris ; ignorée avec `--home`). Un lien déjà présent n'est jamais remplacé, même cassé ; un `CLAUDE_CONFIG_DIR` non absolu est refusé (erreur, rien d'installé).
- Vérifier depuis l'emplacement installé : `node "<chemin installé>/scripts/cli.mjs" auth test`.
- Supprimer `$WORK`.

## Rapport final

En quelques lignes : voie suivie et pourquoi ; chemin installé et état du lien Claude ; nombre de commandes retenues / opérations au catalogue ; identité renvoyée par `auth open` / `auth test` (jamais le token) ; résultat de la validation (ce qui a été testé, ce qui ne l'a pas été) ; éventuels défauts du runtime ; rappel : **redémarrer les sessions d'agents** (Claude Code, Cursor) pour qu'elles voient le nouveau skill, et désactiver le MCP de l'outil si l'utilisateur ne veut plus qu'il soit utilisé.

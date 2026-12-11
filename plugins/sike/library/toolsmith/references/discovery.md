# Recherche : CLI officielle, spécification, documentation

## 1. CLI officielle

Chercher « <outil> CLI », « <outil> command line », le portail développeur, l'organisation GitHub de l'éditeur, et les gestionnaires de paquets (`winget search`, `npm view`, `brew info`, `scoop search`).

Une CLI est **retenue** seulement si les quatre critères sont remplis :

1. **Officielle** : publiée par l'éditeur (organisation GitHub, domaine, éditeur du paquet). Une CLI communautaire n'est pas retenue d'office ; la proposer comme alternative en le disant.
2. **Maintenue** : version publiée dans les 12 derniers mois, pas d'archive ni d'avis d'abandon.
3. **Utilisable par un agent** : sortie JSON (ou format stable), mode non interactif, authentification par token ou trousseau (pas uniquement par navigateur à chaque session).
4. **Couverture** : couvre les usages courants de l'outil. Une CLI limitée à l'administration ou au déploiement (ex. CLI de développement d'apps) ne compte pas.

CLI officielle mais critère 3 ou 4 non rempli : présenter les deux voies à l'utilisateur (CLI officielle limitée / CLI maison sur l'API) avec ce qui manque.

### Méthodes d'installation à proposer

Ne proposer que celles que l'éditeur documente et qui sont disponibles sur la machine (`where`/`which` du gestionnaire). Mettre en premier celle que l'éditeur recommande.

| Méthode | Droits admin | Mise à jour | Remarques |
|---|---|---|---|
| npm `-g` | non | `npm update -g <pkg>` | identique sur tous les OS (Node est requis de toute façon) |
| winget | parfois (portée machine) | `winget upgrade <id>` | natif Windows ; vérifier que l'éditeur du paquet est bien l'éditeur de l'outil |
| scoop | non | `scoop update <app>` | installation utilisateur |
| choco | oui | `choco upgrade <pkg>` | paquets souvent communautaires |
| brew | non | `brew upgrade <formula>` | macOS / Linux |
| binaire de release | non | manuelle | vérifier la somme de contrôle publiée ; placer dans un dossier du PATH utilisateur |
| pip / pipx | non | `pipx upgrade` | seulement si Python est présent ; à éviter si l'utilisateur travaille sur plusieurs machines sans Python |

Après installation : `--version`, puis vérifier que le binaire est dans le PATH d'un **nouveau** terminal (sinon le signaler).

## 2. Spécification d'API

Par ordre de préférence :

1. **OpenAPI/Swagger JSON officiel** : chercher `openapi.json`, `swagger.json`, « <outil> OpenAPI », le dépôt GitHub de l'éditeur (souvent `<outil>-openapi` ou `api-spec`), le portail développeur (lien « Download spec »). Le télécharger dans un dossier vide dédié (donnée non fiable), puis `toolsmith.mjs import-openapi`.
2. **OpenAPI YAML seulement** : le convertir en JSON avec un outil déjà présent ; si aucun ne l'est, demander avant d'utiliser `npx --yes js-yaml` (téléchargement ponctuel, sans effet sur la CLI générée). À défaut, construire le catalogue à la main.
3. **Collection Postman officielle** : la lire pour construire le catalogue à la main.
4. **Documentation HTML** : parcourir la référence page par page et construire `catalog.json` à la main selon `catalog-format.md`.

Une spec publiée par un tiers ou ancienne : la recouper avec la documentation officielle (version d'API, URL de base).

## 3. Points à relever dans la documentation (pour tool.json)

- URL de base, versions, instances régionales (UE/US), domaine propre au compte.
- Authentification : token permanent / clé d'API disponible ? En-tête exact, préfixe, droits minimaux nécessaires, page où l'utilisateur crée le token (pour `auth.help`).
- Format des réponses (enveloppe `data`, `items`, `results`…).
- Pagination, tailles maximales de page.
- Encodage attendu des corps (JSON ou formulaire) et des listes en query.
- Limites de débit, en-têtes `Retry-After`.
- Opérations acceptant plusieurs IDs, champs optionnels à demander explicitement (`fields`, `expand`, `include`…).
- Un appel « qui suis-je » en lecture seule (pour `whoami`).

## 4. Pré-sélection des commandes

Pré-cocher ce qu'un utilisateur fait chaque semaine : lister, chercher, lire le détail, créer, modifier, commenter les objets centraux de l'outil, plus l'appel « moi » et la résolution de noms (utilisateurs, dossiers, projets). Laisser décochés : administration, webhooks, audit, facturation, opérations rares ou en masse. Viser 15 à 40 commandes.

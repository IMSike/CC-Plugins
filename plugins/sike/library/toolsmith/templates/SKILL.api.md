---
name: {{NAME}}
description: "À COMPLÉTER — « Accès à {{DISPLAY}} en ligne de commande (API REST) : <objets manipulés : tâches, projets…>. À utiliser dès qu'il faut lire, chercher, créer ou modifier des données {{DISPLAY}}, à la place du MCP {{DISPLAY}}. Mots-clés : <termes que l'utilisateur emploie>. »"
---

# {{DISPLAY}}

CLI maison générée par toolsmith (Node ≥ 18, aucune dépendance). Dans ce document, **`{{NAME}}`** est une abréviation (ce n'est pas une commande du PATH) ; toujours exécuter :

```bash
node "{{SKILL_DIR}}/scripts/cli.mjs"
```

## Authentification

Vérifier d'abord : `{{NAME}} auth status` (`configured: true` attendu), puis `{{NAME}} auth test`.

Si rien n'est configuré (ou token refusé) : **ne jamais demander le token dans la conversation**. Prévenir l'utilisateur qu'une fenêtre va s'ouvrir, puis lancer (délai d'outil ≥ 6 min) :

```bash
{{NAME}} auth open        # --timeout <s>, 300 par défaut
```

Une nouvelle fenêtre de terminal affiche où obtenir le token, le demande en saisie masquée, le teste, redemande s'il est refusé, le chiffre dans le trousseau du système (Windows : DPAPI, macOS : Trousseau, Linux : Secret Service) et se ferme. La commande attend la fin et renvoie `{"state":"ok","identity":"…"}` (code 0), `aborted`/`error` (1), `timeout` (4) ou `no-window` (5 : demander alors à l'utilisateur de lancer la commande `manual` indiquée dans son propre terminal). C'est la seule source d'identifiants de la CLI : ni variable d'environnement, ni fichier en clair.

À COMPLÉTER — où et comment l'utilisateur obtient le token (URL, droits nécessaires).

## Sortie

JSON compact sur stdout ; erreurs JSON sur stderr (code 2 = authentification, 1 = autre).

- `--select id,title,dates.due` : ne garder que ces champs (notation pointée) ; à utiliser systématiquement sur les listes.
- `--all` : suivre la pagination ; `--max N` : plafonner le nombre d'éléments.
- `--pretty` : JSON indenté ; `--envelope` : réponse brute, sans extraction des données ; `--out fichier` : enregistrer le corps (téléchargements) ; `--verbose` : afficher la requête.
- Valeurs de type liste : `--ids a,b,c` ou `--ids '["a","b"]'` ; objets : JSON.
- Paramètre d'API portant le nom d'une option de sortie (ex. `select`) : `--select` va à l'API, l'option de sortie s'écrit `--cli-select` (`describe <id>` l'indique). `--param nom=valeur` passe aussi n'importe quel paramètre.
- Valeur commençant par `--` : `--nom=--valeur`. Sous Git Bash, les valeurs du type `/a/b` peuvent être converties en chemins Windows : préfixer la commande par `MSYS_NO_PATHCONV=1` en cas de doute.
- Ne jamais passer le token ou un en-tête `Authorization` en argument : refusé (code 2).

## Commandes

<!-- toolsmith:commands:start -->
<!-- toolsmith:commands:end -->

## Autres opérations

Le catalogue couvre toute l'API documentée ; seules les commandes ci-dessus sont listées ici.

- `{{NAME}} ops --all --search <mot>` : chercher une opération ; `{{NAME}} describe <id>` : ses paramètres.
- `{{NAME}} call <id> --param valeur …` : exécuter n'importe quelle opération du catalogue.
- `{{NAME}} raw <METHOD> <chemin> [--query k=v …] [--body '{…}' | --body @fichier.json]` : requête libre (même authentification, même sortie).
- `{{NAME}} ops promote <id…>` : ajouter durablement une opération aux commandes de ce skill (sur demande de l'utilisateur).

## Particularités de {{DISPLAY}}

À COMPLÉTER — identifiants, formats de dates, champs à demander explicitement, limites de débit, pièges constatés pendant la validation, enchaînements courants (ex. retrouver un dossier par son nom puis lister ses tâches).

# Format de `tool.json`, `catalog.json` et `hooks.mjs`

Le runtime `scripts/cli.mjs` est générique et identique pour tous les outils : **tout ce qui est propre à un outil va dans ces trois fichiers**, jamais dans `cli.mjs`.

## tool.json

```jsonc
{
  "name": "wrike",                       // slug = nom du dossier du skill = name du SKILL.md
  "displayName": "Wrike",
  "toolsmith": { "kind": "api", "created": "2026-11-18" },
  "baseUrl": "https://www.wrike.com/api/v4",   // https obligatoire (http accepté seulement pour localhost)
  "auth": {
    "type": "bearer",                    // bearer | header | basic | query | none
    "header": "Authorization",           // bearer/header : en-tête utilisé
    "prefix": "Bearer ",                 // bearer : défaut "Bearer " ; header : préfixe éventuel
    "queryParam": "",                    // query : nom du paramètre (ex. "api_key")
    "prompt": "Token permanent",         // libellé de la saisie masquée de `auth set`
    "help": "Wrike > Apps & Integrations > API > Create token"
  },
  "defaultHeaders": {},
  "bodyEncoding": "json",                // json | form (x-www-form-urlencoded ; objets/listes sérialisés en JSON)
  "arrayFormat": "repeat",               // listes en query : repeat (a=1&a=2) | csv (a=1,2) | json (a=["1","2"])
  "response": { "dataPath": "data" },    // chemin des données dans la réponse ("" = réponse entière)
  "pagination": { "type": "none" },      // voir ci-dessous
  "whoami": { "method": "GET", "path": "/contacts", "query": { "me": "true" }, "select": ["id", "firstName", "lastName"] }
}
```

- `basic` : le secret stocké est `utilisateur:token` (ex. Jira Cloud : `email:api_token`) ; le dire dans `auth.prompt`.
- `baseUrl` : fixe (pas de surcharge par variable d'environnement : le token ne doit pouvoir partir que vers l'outil). Instance régionale ou auto-hébergée : la mettre directement ici.
- Token : caractères ASCII imprimables seulement (espace autorisé pour `basic`) ; une saisie non conforme est refusée sans être enregistrée.
- `defaultHeaders` : en-têtes fixes de chaque appel ; jamais l'en-tête d'authentification (`Authorization`, celui de `auth.header`) : `check` le refuse, le token vient du trousseau.
- `whoami` : appel en lecture seule, peu coûteux, qui prouve que l'authentification marche (`auth test`).

### Pagination

| `type` | Champs | Fonctionnement |
|---|---|---|
| `none` | — | une seule requête |
| `token` | `requestParam`, `responseField`, `sizeParam`?, `pageSize`? | relance avec `requestParam=<valeur de responseField>` (chemin pointé) |
| `page` | `pageParam`, `sizeParam`?, `pageSize`?, `start` (défaut 1) | incrémente la page tant qu'une page pleine revient |
| `offset` | `offsetParam`, `sizeParam`?, `pageSize`? | avance de la taille reçue tant qu'une page pleine revient |
| `link` | — | en-tête `Link: <…>; rel="next"` (GitHub, GitLab…) |

`sizeParam` + `pageSize` : taille de page demandée automatiquement avec `--all` (si l'agent ne l'a pas fixée). Fin de pagination `page`/`offset` : page vide ou plus courte que la première (un serveur qui plafonne la taille demandée est donc bien parcouru). Garde-fous : arrêt sur jeton ou page répétés, plafond de 1000 pages. Pagination atypique (curseur dans un en-tête, corps POST…) : `hooks.nextPage`.

## catalog.json

```jsonc
{
  "source": "https://developers.wrike.com/api/v4/",  // spec ou documentation d'origine
  "generated": "2026-11-18",
  "operations": [
    {
      "id": "tasks.list",                // ressource.action, minuscules [a-z0-9-] ; la commande devient `tasks list`
      "resource": "tasks",
      "method": "GET",
      "paths": ["/tasks", "/folders/{folderId}/tasks", "/spaces/{spaceId}/tasks"],
      "summary": "Liste les tâches (compte, dossier ou espace)",
      "description": "…facultatif, court…",
      "docUrl": "https://…",             // facultatif
      "bodyEncoding": "form",            // facultatif : surcharge tool.json pour cette opération
      "params": [
        { "name": "folderId", "in": "path", "type": "string", "description": "Dossier ou projet" },
        { "name": "status", "in": "query", "type": "string", "enum": ["Active", "Completed", "Deferred", "Cancelled"] },
        { "name": "fields", "in": "query", "type": "array", "description": "Champs optionnels à inclure" }
      ],
      "selected": true                   // true = commande listée dans le SKILL.md
    }
  ]
}
```

- **Exhaustivité** : toutes les opérations documentées entrent au catalogue, retenues ou non. Les non retenues restent appelables par `call <id>` et visibles par `ops --all` / `describe`.
- **Plusieurs chemins** : quand une même opération existe à plusieurs niveaux (global, par parent), lister les chemins dans `paths` ; le runtime choisit le plus spécifique dont tous les paramètres sont fournis.
- `method` : `GET` | `POST` | `PUT` | `PATCH` | `DELETE` | `HEAD`.
- `in` : `path` | `query` | `body` | `header`. Paramètre non déclaré passé par l'agent : envoyé en query (GET/DELETE/HEAD) ou en corps (autres), avec un avertissement.
- **Jamais de paramètre d'authentification** (`Authorization`, `auth.header`, `auth.queryParam`) au catalogue : le token vient du trousseau ; la CLI refuse de les recevoir en argument et `check` les signale. `import-openapi` les écarte (y compris les noms déclarés dans `securitySchemes`).
- **Noms réservés** : une ressource ne peut pas s'appeler `auth`, `ops`, `raw`, `describe`, `call` ou `help` (commandes internes) ; `import-openapi` la renomme `<nom>-api`.
- **Paramètre homonyme d'une option de sortie** (`select`, `query`, `body`, `header`, `all`, `max`, `out`, `pretty`, `envelope`, `verbose`, `help`, `param`) : pour cette opération, `--select` va à l'API et l'option de sortie s'écrit `--cli-select` ; le noter dans « Particularités » du SKILL.md si l'opération est retenue (`check` le signale).
- `type` : `string` | `integer` | `number` | `boolean` | `array` | `object`. Un ID multiple dans le chemin (`/tasks/{taskId}` acceptant `a,b,c`) : `type: "array"` sur le paramètre de chemin.
- `summary` : en français, une ligne, orientée usage (c'est ce que l'agent lit dans le SKILL.md ; l'import et le rendu n'en gardent que la première ligne, 120 caractères au plus, sans `<!--`).
- **Noms d'action** : `list`, `get`, `create`, `update`, `delete`, puis verbes métier (`search`, `move`, `download`…). Pas de doublon d'id.

## hooks.mjs (facultatif)

Dans `scripts/hooks.mjs`, uniquement si `tool.json` ne suffit pas :

```js
// req = { method, path, query: [[clé, valeur]…], headers, body, bodyEncoding }
export async function beforeRequest(req, { tool }) { return req; }       // signature, en-têtes calculés…
export async function afterResponse(data, { tool, res }) { return data; } // normalisation
export async function nextPage(data, req, { tool, res }) { return null; } // requête suivante, ou null
```

Garder les hooks courts et commentés ; ils sont conservés lors d'une mise à jour du skill.

**Redirections.** Le runtime suit lui-même les redirections (10 au plus, `http`/`https` seulement ; 303, et 301/302 après un POST, deviennent un GET sans corps ; 307/308 gardent méthode et corps). Vers une **autre origine** (schéma, hôte ou port différent : `https` → `http` ou un autre port du même hôte compte), il ne garde que `Accept`, `Accept-Language`, `Content-Language`, `Content-Type` et `User-Agent`, et jamais un en-tête que `beforeRequest` a ajouté ou modifié : le token, `Cookie`, `Proxy-Authorization`, les `defaultHeaders` de `tool.json`, un `--header` et tout en-tête calculé par un hook (signature…) ne partent pas, pour ce saut et les suivants. Une redirection vers une autre origine qui renverrait le corps de la requête (307, 308, ou 301/302 après un PUT) est **refusée** (erreur, code 1) : ce corps n'était destiné qu'à l'API. Une API qui redirige vers un autre domaine (stockage de fichiers…) reçoit donc une requête sans authentification : c'est voulu (un lien présigné porte sa propre autorisation dans l'URL).

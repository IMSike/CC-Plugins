# Guider l'utilisateur pour le stockage du token

Règles absolues :

- **Le token ne transite jamais par la conversation** : l'agent ne le demande pas, ne le lit pas, ne l'affiche pas (`auth status` indique seulement s'il est configuré).
- **Une seule méthode : le trousseau natif du système**, alimenté par la saisie de l'utilisateur dans une fenêtre de terminal ouverte par l'agent (`auth open`). Pas de variable d'environnement, pas de fichier en clair, pas de repli.
- **Partir du principe qu'aucun token n'existe** sur la machine. Ne pas chercher, réutiliser ni citer un token, une variable d'environnement ou une configuration (MCP, scripts…) déjà présents, même s'ils concernent le même outil.

## Stockage natif selon l'OS

| OS | Mécanisme | Emplacement | Protection |
|---|---|---|---|
| Windows | DPAPI (portée utilisateur) | `~/.config/toolsmith/secrets/<outil>.dpapi` (contenu chiffré) | clé liée à la session Windows : illisible depuis un autre compte ou une autre machine (même protection que le Gestionnaire d'identifiants) |
| macOS | Trousseau (`security`) | entrée `toolsmith.<outil>` | Trousseau de session |
| Linux | Secret Service (`secret-tool` : GNOME Keyring, KWallet) | entrée `service=toolsmith.<outil>` | trousseau de session |

Linux sans `secret-tool` (`auth status` → `backend: aucun`) : la CLI refuse d'enregistrer. Guider l'installation (`libsecret-tools` sur Debian/Ubuntu, `libsecret` sur Fedora/Arch) et l'ouverture d'un trousseau de session ; sur un serveur sans session graphique, le signaler à l'utilisateur plutôt que de contourner.

## Saisie : `auth open` (lancé par l'agent)

1. Prévenir l'utilisateur en une phrase : une fenêtre de terminal va s'ouvrir ; où créer le token (`tool.json > auth.help`) et avec quels droits minimaux.
2. Lancer `node "<skill>/scripts/cli.mjs" auth open` avec un délai d'outil d'au moins 6 minutes (attente par défaut : 300 s, `--timeout` pour changer).
3. Dans la fenêtre (Windows : nouvelle console ; macOS : Terminal ; Linux : premier terminal graphique trouvé), la CLI affiche l'aide, demande le token en saisie masquée, le **teste** par l'appel `whoami` :
   - refusé ou erreur réseau ⇒ rien n'est enregistré, la saisie est redemandée ;
   - caractère non autorisé (espace, accent, caractère de contrôle) ⇒ refusé sans test ni enregistrement, saisie redemandée ;
   - accepté ⇒ chiffré dans le trousseau, relu pour vérification, identité affichée, fenêtre fermée après 2,5 s ;
   - Ctrl+C ou fermeture de la fenêtre ⇒ `aborted`, signalé immédiatement à l'agent.
4. Résultat de `auth open` (JSON, sans le token) :

| `state` | Code | Suite |
|---|---|---|
| `ok` (+ `identity`) | 0 | annoncer « connecté en tant que … » et continuer |
| `aborted` / `error` | 1 | demander à l'utilisateur s'il veut réessayer |
| `timeout` | 4 | la fenêtre peut encore être ouverte : demander à l'utilisateur où il en est, puis `auth status` |
| `no-window` | 5 | pas de terminal graphique (SSH, serveur) : demander à l'utilisateur de lancer la commande `manual` dans son propre terminal, puis `auth test` |

Ne jamais lancer `auth set` depuis l'agent sans fenêtre : sans terminal interactif, la saisie serait lue en clair et pourrait transiter par la conversation. Même chose pour `! node … auth set` dans Claude Code.

## Voie A : CLI officielle

Même principe avec la commande de connexion de la CLI (ex. `gh auth login`), ouverte dans une nouvelle fenêtre ; l'agent attend le retour de l'utilisateur puis vérifie l'état de connexion :

- Windows : `cmd.exe /d /s /c start "<Outil> - connexion" <binaire> <commande de connexion>`
- macOS : `osascript -e 'tell application "Terminal" to do script "<binaire> <commande>; exit"' -e 'tell application "Terminal" to activate'`
- Linux (session graphique) : `x-terminal-emulator -e sh -c '<binaire> <commande>'` (ou `gnome-terminal --`, `konsole -e`, `xterm -e`)

Le secret est indexé par le nom de l'outil : enregistré une fois, il sert au skill installé comme au dossier de travail de toolsmith. Sur une autre machine, refaire `auth set` (DPAPI et trousseaux ne se transfèrent pas, c'est voulu).

## Ce que la CLI ne laisse pas sortir

- Tout ce qu'elle affiche, sur stdout comme sur stderr (résultats, erreurs, `--verbose`, curseur de page suivante, messages de pagination), passe par un masque : le token (pour `basic`, aussi sa partie mot de passe, après le premier `:`, et sa forme base64) et leurs encodages dans une URL ou du JSON deviennent `***`, même quand l'API le renvoie elle-même. Seul un fichier écrit par `--out` garde les octets reçus, sans masque : c'est le contenu de l'API, qui ne passe pas par la conversation (une réponse binaire sans `--out` n'affiche que son type et sa taille).
- Une redirection vers une autre origine ne reçoit ni le token ni aucun en-tête hors d'une courte liste sûre, ni le corps de la requête : une redirection qui le renverrait (307, 308, ou 301/302 après un PUT) est refusée (voir `catalog-format.md`, « Redirections »).

## Révocation / changement

`auth set` remplace le secret existant ; `auth clear` le supprime du trousseau. Un token compromis se révoque dans l'outil lui-même.

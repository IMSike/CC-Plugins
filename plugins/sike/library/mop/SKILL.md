---
name: mop
description: Fait le ménage dans un dépôt git (ou dans chaque dépôt d'un dossier) — branches locales et distantes dont le travail est déjà intégré (merge, squash, rebase, PR fusionnée), worktrees terminés ou disparus, stashes redondants, refs de suivi périmées, caches d'outils laissés dans .git. Par défaut ne supprime que ce dont le contenu existe ailleurs (preuve à l'appui), sans poser de question. Avec --older-than=N, propose aussi le travail abandonné depuis N jours, après confirmation. Ne crée aucun fichier, ne touche jamais au travail en cours, aux branches longues, ni à la configuration.
disable-model-invocation: true
argument-hint: "[chemin] [--older-than=N] [--remote] [--protect=glob,…] [--target=branche,…]"
metadata:
  requires: "node>=18 git>=2.40"
---

# mop

Arguments : `$ARGUMENTS`

- `chemin` (optionnel) : dépôt à nettoyer (défaut : dépôt courant). Si c'est un **dossier contenant des dépôts**, chaque sous-dossier dont `.git` est un **dossier** est traité (un `.git` fichier = worktree d'un autre dépôt, couvert par celui-ci) ; rapport consolidé, une seule confirmation pour l'ensemble.
- `--older-than=N` (jours) : rend aussi supprimable le travail **non intégré** inactif depuis au moins N jours (branches jamais fusionnées, modifications non commitées, stashes, tags locaux…). Ces suppressions **perdent** du travail : elles ne se font qu'après **une** confirmation. Sans ce flag : aucune date de péremption ; rien n'est supprimé sans la preuve que son contenu existe ailleurs (et, pour une ref, sans que la commande qui l'annule soit imprimée).
- `--remote` : supprime aussi les branches **du serveur** dont le travail est intégré (sans perte, sans question). Avec `--older-than`, les branches distantes non intégrées et inactives sont ajoutées à la confirmation.
- `--protect=…`, `--target=…` : transmis à `inventory.mjs` (sens en tête du script). Une branche nommée par `--target` sert de preuve aux autres : elle est protégée, jamais proposée. Elle doit être écrite exactement comme git la range (`git branch` : même casse, sans expression de révision comme `~0`, `^{}`, `@{0}`), locale ou `origin/<nom>` existante, et pas une ref symbolique (`git symbolic-ref`) ; sinon l'inventaire s'arrête (exit 2) sans rien lire. Une branche longue symbolique (`dev` → `feat`) ne sert jamais de cible, et sa destination est conservée. `--protect` ajoute des motifs (ex. `--protect=hotfix/*,client-*`) à ceux déjà protégés : branches longues, `release/*`, `releases/*`, `support/*`, `maintenance/*`, `stable/*`, `gh-pages`, `v[0-9]*`, et les branches de git-annex (`git-annex`, `synced/*`, `adjusted/*`).

Objectif : un dépôt où il ne reste que ce qui sert, sans jamais perdre de travail sans accord explicite. Le tri est fait par **script, sur preuves** ; ne le remplace pas par une intuition. Les faits qui fondent les règles sont dans [references/findings.md](references/findings.md) : lis-le avant la première exécution.

**Chemins (Windows/Git Bash compris)** : node lit mal `/c/Users/…`. Toujours des chemins `C:/…` :
`SK="$(cd "<dossier de ce skill>/scripts" && (pwd -W 2>/dev/null || pwd))"`, et les chemins git via `--path-format=absolute`.

## Règles non négociables

1. **Nettoyer, pas ajouter.** Aucun fichier, aucune ref, aucune sauvegarde créés dans le dépôt : l'inventaire va dans un dossier temporaire du système, supprimé en fin de run. Aucune modification de la config utilisateur (`~/.gitconfig`, `git config --global`, `gh config`) ni de celle du dépôt (`fetch.prune`… sont **suggérés** dans le rapport, pas appliqués). Pas d'installation d'outil.
2. **Le tri vient de `inventory.mjs`, l'action de `apply.mjs`.** Aucune suppression à la main (`git branch -D`, `git worktree remove`, `git stash drop`, `rm -rf`…) : `apply.mjs` revérifie chaque élément juste avant d'agir. Interdits en toutes circonstances : `git clean -x/-X`, `git reset --hard`, `git stash clear`, `git push --force` (autre que le `--force-with-lease` de suppression du script), `git gc`, `git reflog expire`, `git fetch --prune` / `git remote prune` (le script retire les refs de suivi périmées une à une), suppression de tags sur le serveur, fermeture de PR, réglages du dépôt GitHub.
3. **Verdicts du script, pas les tiens.** `safe` = preuve que le contenu existe ailleurs : supprimé sans question. `lossy` = la suppression perd quelque chose ; n'existe qu'avec `--older-than` ; appliqué **seulement** si l'utilisateur le confirme. `keep` = jamais (`apply.mjs` le refuse). Tu ne promeus pas un `lossy` en `safe`, ni l'inverse ; un verdict qui te semble faux est un défaut du script à signaler (règle 6).
4. **Autres sessions.** D'autres chantiers peuvent tourner en parallèle (worktrees de Claude Code, runs de skills, éditeur ouvert). Branche, worktree ou dossier actif depuis moins de 24 h, verrou git, opération en cours, fichier modifié depuis l'inventaire ⇒ jamais supprimé, quel que soit `--older-than`. Ne jamais arrêter un processus pour libérer un dossier : un échec de suppression (fichier verrouillé sous Windows) est rapporté, pas forcé.
5. **Questions : seulement quand du travail serait perdu.** Pas de question par défaut ni pour `--remote` (sans perte). Une seule question `AskUserQuestion` quand `--older-than` produit des éléments `lossy`.
6. **Les fichiers du skill ne se modifient pas pendant un run.** Script défectueux ⇒ le copier dans un dossier temporaire hors du dépôt, corriger la copie, l'utiliser, et le signaler en tête du rapport (fichier, défaut, correctif).

## Phase 0 — Cadrage

```bash
ROOT=$(git -C "<chemin>" rev-parse --path-format=absolute --show-toplevel)
git -C "$ROOT" fetch --all --quiet     # sans --prune : met les cibles à jour, ne supprime rien
```

- `fetch` en échec (hors ligne, droits) ⇒ continuer : l'inventaire le signale dans ses limites et ne juge plus que sur l'état local (une branche fusionnée sur un serveur non récupéré passe pour non fusionnée : du côté sûr).
- Dépôt nu ou `git` < 2.40 ⇒ le script s'arrête (exit 2) : le dire, ne pas contourner.
- Lire `AGENTS.md` / `CLAUDE.md` du dépôt : une branche ou un dossier qu'ils déclarent important va dans `--protect`.

## Phase 1 — Inventaire (lecture seule)

```bash
OUT=$(node "$SK/inventory.mjs" --cwd "$ROOT" --sizes [--older-than N] [--protect …] [--target …] | tail -1)   # chemin de inventory.md
[ -f "$OUT" ] || { echo "inventaire en échec" >&2; OUT=; }
INV="$(dirname "$OUT")/inventory.json"
```

`OUT` vide (inventaire en échec : son message d'erreur est sur la sortie d'erreur) ⇒ s'arrêter là : ni application, ni suppression de dossier, le rapporter.

Lecture seule garantie (`GIT_OPTIONAL_LOCKS=0`, objets de `merge-tree` dans un magasin temporaire). Seul effet possible : git « rafraîchit » la date d'un objet existant qu'il recalcule. `--sizes` peut prendre une minute sur de gros `node_modules` : l'omettre en mode multi-dépôts si c'est trop long.

| Type (`kind`) | Sans perte (`safe`) quand… | Avec `--older-than=N` (`lossy`) |
|---|---|---|
| Branche locale | son contenu est dans une **cible** (branche par défaut + branches longues `main/master/dev/develop/staging/preprod/prod/release…`, distantes et locales) : ancêtre, commits équivalents (`git cherry`), contenu absorbé (`git merge-tree` : squash), ou PR fusionnée dans une cible ou une branche protégée avec ce commit de tête ou un commit qui le suit (la PR porte tout ce que la branche locale porte) — sans PR ouverte ; une branche vers laquelle pointe une ref symbolique, directement ou au bout d'une chaîne (`s1` → `s2` → `wip` : `s2` et `wip`), est toujours conservée | commits non intégrés (jamais poussée, upstream supprimé, PR fermée, PR fusionnée puis commits ajoutés), inactive ≥ N j : l'inactivité se lit dans le reflog de la branche, lu par git (refs en fichiers ou reftable), jamais dans la date de son commit ; sans reflog ni fichier de ref propre, conservée. Une branche symbolique (un lien) : perdu à la suppression « rien (lien symbolique) » |
| Worktree | sa branche (ou son HEAD détaché) est intégrée, il est propre, et ses fichiers ignorés sont « régénérables » ou des copies identiques, octet pour octet, de ceux du worktree principal, et ses refs propres (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`) pointent sur des commits intégrés (une ref propre qui nomme autre chose qu'un commit est une perte ; une ref propre symbolique le fait conserver). « Régénérable » désigne une liste fixe de noms, reconnus à n'importe quel niveau du chemin, sans regarder le contenu : sorties de build (`dist`, `build`, `out`, `target`, `bin`, `obj`, `.next`…), dossiers de dépendances (`node_modules`, `venv`, `.yarn`, `.terraform`…), caches, rapports de test (`coverage`, `reports`…), journaux (`logs`, tout `*.log`) et fichiers temporaires (`tmp`) ; un dossier ignoré non régénérable de plus de 20 000 entrées (non vérifiable) le fait conserver, comme un autre worktree, dépôt ou sous-module imbriqué dedans, même dans un dossier de fichiers suivis (il partirait avec lui), un dossier git (dépôt nu, `--separate-git-dir` d'un autre dépôt : `HEAD` à côté de `objects/` ou `refs/`, ou un `.git`) même dans un dossier ignoré régénérable (`build/`, `tmp/`, `node_modules/`…), ou les dépôts git de ses sous-modules gardés dans sa trace (`.git/worktrees/<id>/modules`, même désinitialisés). Le contenu de sa trace est jugé comme celui d'un worktree disparu : un fichier inconnu (clés d'un outil comme `git-crypt/`, fichier d'une opération que mop ne lit pas comme en cours : `BISECT_START`, `MERGE_MODE`, `REBASE_HEAD`…), une opération en cours (dont `sequencer/` et `MERGE_AUTOSTASH`), un verrou, ou un fichier `.git` qui mène ailleurs que sa trace le font conserver. Son activité, elle, ne se lit pas dans tous les fichiers de sa trace (comme pour un worktree disparu) mais dans `index`, `HEAD` et `logs/HEAD`, dans les restes d'opérations terminées, et dans ses fichiers modifiés, masqués ou ignorés. Dans un dépôt reftable, tout worktree est conservé | modifications non commitées, fichiers suivis modifiés mais masqués à `git status` (marqués `--skip-worktree` ou `--assume-unchanged`, ou réécrits à taille et date égales : chaque fichier suivi est comparé à l'index par son hash ; nommés dans la raison), fichiers ignorés uniques (`.env.local`…), refs propres non intégrées ou restes d'opérations terminées dans sa trace (`EDIT_DESCRIPTION`, `MERGE_RR`…), inactif ≥ N j — supprimés avec `--force` |
| Worktree disparu | sa branche existe encore, ou son HEAD est intégré (mêmes preuves qu'une branche), ses refs propres (`refs/worktree/*`, `refs/bisect/*`, `refs/rewritten/*`, gardées dans sa trace) pointent sur des commits intégrés, aucun dossier orphelin ne pointe sur sa trace dans `.git/worktrees`, et cette trace ne contient que les fichiers propres de git (HEAD, index, reflog, refs, `reftable/`, motifs de sparse-checkout dans `info/`…) : les dépôts git de ses sous-modules (`modules/`, seul accès possible à leurs commits non poussés), l'état d'une opération en cours, un verrou ou tout fichier inconnu la font conserver ; aucun fichier de sa trace n'a bougé depuis 24 h (dossier peut-être déplacé à la main par une autre session) ; le dépôt n'est pas reftable ; seule sa trace part (`git worktree remove <chemin>`, jamais `git worktree prune` qui les retire toutes). Sinon conservé : dossier déplacé ⇒ `git worktree repair <nouveau chemin>` | branche ou HEAD prouvé, mais refs propres non intégrées, ou restes d'opérations terminées dans sa trace (`EDIT_DESCRIPTION`, `TAG_EDITMSG`, `NOTES_EDITMSG`, `MERGE_RR`, `SQUASH_MSG`, `MERGE_MSG`, nommés dans la raison), inactifs ≥ N j |
| Dossier orphelin | jamais (contenu non vérifiable) | ancien worktree dont git a perdu la trace, dont aucun fichier, à toute profondeur, n'a bougé depuis N j ; trop gros pour être daté entier (> 20 000 entrées), ou contenant un worktree, dépôt, dossier git (dépôt nu…) ou sous-module imbriqué ⇒ conservé |
| Stash | vide, ou modifications déjà dans une cible ou sa branche d'origine (seulement si cette branche est conservée par l'inventaire) ; jamais s'il contient des fichiers non suivis (`stash -u`), ni si son index (`stash^2`) porte des modifications indexées, différentes de son arbre de travail, que la cible ne contient pas | non redondant, ≥ N j |
| Ref de suivi | branche supprimée sur le serveur, et son commit est prouvé ailleurs : dans une cible (mêmes preuves qu'une branche) ou dans une ref durable qui reste quoi qu'on applique — seulement une branche locale conservée ou protégée, un tag, ou la ref de suivi d'un remote configuré dont le serveur a toujours la branche ; jamais une ref temporaire (`refs/prefetch/`, `refs/bisect/`, `refs/rewritten/`, `refs/worktree/`, `refs/stash`, ref racine), symbolique, d'un espace inconnu, ni la ref d'un élément `safe` ou `lossy` de l'inventaire (comme un tag local non poussé) — qui le contient encore au moment d'agir. Celle d'une branche cible ou protégée (`origin/develop`…) supprimée sur le serveur est toujours conservée, et ne prouve plus rien : une branche fusionnée seulement dans celle-ci n'est plus sans perte. Seules les refs qu'un remote configuré récupère (`remote.<nom>.fetch`) sont examinées : celles d'un remote retiré ou d'un autre outil (`refs/remotes/git-svn`, ce que nomment les `svn-remote.*`, git-p4…), les refs symboliques et celles des branches de git-annex ne sont jamais proposées | branche supprimée sur le serveur, commit introuvable ailleurs, ref inactive ≥ N j |
| Branche distante ⚠ (`--remote`) | mêmes preuves qu'une branche locale ; une branche qui **pointe** juste sur la ligne principale n'est jamais touchée sans PR fusionnée (peut être fraîchement créée par un collègue) | non intégrée, dernier commit ≥ N j |
| Tag local | jamais | absent du serveur, créé ou déplacé il y a ≥ N j : date de son reflog ou de son fichier de ref, ou celle du tag annoté ; un tag léger sans reflog ni fichier propre (rangé dans `packed-refs` ou reftable) n'a pas de date connue et n'est jamais proposé pour son âge |
| Artefact dans .git | caches connus, re-téléchargeables : seulement `npm-cache`, `pnpm-store` et `browsers` sous `.git/sanitize-deps/<run>/` (tout autre dossier, d'un autre outil ou `.git/sl/` de Sapling, n'est jamais un cache) ; un dossier git dedans (clone nu…), ou plus de 100 000 dossiers à parcourir pour le vérifier ⇒ conservé | rapports/journaux d'outils (`.git/sanitize-deps/<run>`…), dont aucun fichier, à toute profondeur, n'a bougé depuis N j ; plus de 100 000 entrées (non daté) ⇒ conservé |
| Ref inhabituelle | jamais | `refs/original/`…, créée ou déplacée il y a ≥ N j (reflog ou fichier de ref ; sinon conservée) |
| Opération en cours | jamais (rebase, merge… se terminent à la main) | — |

Tout ce qui ne remplit pas ces conditions est `keep`. Le rapport `inventory.md` donne la raison de chaque verdict. Une ligne de **Limites** (`origin/x pas à jour`, gh indisponible, remote injoignable) ⇒ la corriger si possible (`git fetch`) et relancer l'inventaire avant d'agir.

## Phase 2 — Application sans perte (sans question)

```bash
node "$SK/apply.mjs" --plan "$INV" --all-safe [--remote]
```

- Un plan d'un autre format (inventaire fait par une version précédente du skill) est refusé en entier (exit 2, rien d'appliqué) : relancer l'inventaire.
- Appliquer directement, sans essai à blanc ni question : tous les éléments sont `safe` et chacun est revérifié juste avant (sha de branche, état, dates, fichiers ignorés et refs propres du worktree, aucun worktree ou dépôt imbriqué ni dépôt de sous-module dans sa trace apparu, aucun fichier suivi masqué à `git status` modifié ou apparu, trace d'un worktree, présent ou disparu, sans fichier inconnu ni opération en cours, worktree non verrouillé entre-temps, stash présent, ref qui garde le commit d'une ref de suivi toujours là, branche distante au même commit sur le serveur), **preuve comprise** : la cible (ou la branche d'origine d'un stash) qui prouvait son contenu existe encore, n'est pas supprimée par ce même run (noms de refs comparés sans la casse), et n'a pas bougé depuis l'inventaire, sauf vers un commit qui contient encore ce qu'elle contenait (avance rapide) ou le commit de l'élément, et n'est pas devenue une ref symbolique ; sinon refus. Une ref vers laquelle pointe désormais une ref symbolique n'est pas supprimée. Une preuve par PR fusionnée (côté serveur) n'est pas relue.
- Ordre : worktrees → branches → stashes → refs → serveur → fichiers ; un worktree passe avant sa branche. Si la suppression d'un worktree échoue ou est refusée, sa branche ne part pas dans le même run (un worktree à moitié supprimé peut ne plus la montrer extraite). Un élément est refusé si le répertoire courant est dedans.
- `skipped` = déjà fait (par une autre session) : normal. `refused` = l'état a changé depuis l'inventaire : ne pas insister, le rapporter. `failed` sous Windows = fichier verrouillé (éditeur, serveur de dev, antivirus) : le dire, ne rien forcer ; une entrée `failed` qui porte des `undo` a pourtant perdu son worktree (voir Rapport).

## Phase 3 — Avec perte (seulement avec `--older-than`)

S'il reste des éléments `lossy` : **une** question `AskUserQuestion` (multiSelect), options regroupées par type (« 3 branches jamais fusionnées : feat/a (2 commits, 120 j), … », « 2 worktrees avec modifications non commitées : … »). Chaque option dit **ce qui sera perdu**. Un worktree et sa branche forment une seule option (passer les deux ids). Les branches distantes `lossy` ne figurent que si `--remote`, avec l'auteur du dernier commit. Réponse libre ⇒ ids précis.

```bash
node "$SK/apply.mjs" --plan "$INV" --ids id1,id2,… [--remote]
```

Rien de confirmé ⇒ rien d'appliqué. Pas d'autre question.

## Phase 4 — Rapport

Supprimer le dossier temporaire de l'inventaire, seulement s'il est bien celui de l'inventaire, puis rapporter :

```bash
D="$(dirname "$OUT")"
[ -f "$OUT" ] && case "$(basename "$D")" in mop-*) rm -rf -- "$D" ;; esac
```


- **Supprimé** : par type, avec la place libérée (`freedBytes`). Un worktree dont le journal porte `left` a quitté git mais son dossier est resté (un lien que git a laissé, ou un dossier qu'un processus occupe : git échoue alors après avoir oublié le worktree, statut `failed`) : le nommer, il est à supprimer à la main, avant de lancer ses `undo`. Une entrée `failed` qui porte des `undo` est un worktree que git a oublié en échouant : ses refs propres sont parties, donner ses `undo` comme pour une suppression. Pour chaque ref supprimée (branches, refs, stashes, tags, branche distante, et refs propres d'un worktree supprimé avec lui : champ `refs` du journal), les commandes `undo` du journal (pour un shell POSIX : Git Bash sous Windows), avec le sha : `git branch -D` efface aussi la configuration `branch.<nom>.*` de la branche (upstream, description…), lue juste avant et réécrite par ses `git config --add` ; les refs propres d'un worktree reviennent par un `git -C <chemin> update-ref` enchaîné (`&&`) à son `git worktree add`, sur la même ligne (qui vérifie d'abord que la branche existe), celles d'un worktree disparu (et son HEAD détaché) sous la forme de branches `mop-rescue/<sha>` (de tags du même nom pour une ref qui ne nomme pas un commit). L'annulation fonctionne jusqu'au prochain élagage des objets inaccessibles par Git (`git gc`, que Git lance aussi de lui-même après certaines commandes) : seuls les objets de moins de deux semaines sont sûrs d'y survivre, quelle que soit la date de suppression de la ref ; mop ne le lance jamais. Dire à l'utilisateur que, si une suppression était une erreur, l'`undo` est à lancer **sans attendre, avant tout `git gc`**. Non récupérable : fichiers non commités et ignorés des worktrees supprimés, dossiers supprimés. Pour annuler, restaurer **les branches avant les worktrees** : `git worktree add <chemin> <branche>` échoue tant que la branche n'existe pas.
- **Conservé** : synthèse par raison (« 3 branches non intégrées — relancer avec `--older-than=N` pour les traiter », « 2 worktrees actifs depuis moins de 24 h »). Le détail est dans le rapport, pas besoin de tout lister.
- **Refus/échecs** avec leur raison.
- **Préventions suggérées** (non appliquées, règle 1), seulement si le run en montre le besoin : réglage GitHub « Automatically delete head branches » (beaucoup de branches distantes fusionnées), `git config fetch.prune true` (beaucoup de refs de suivi périmées), suppression du worktree en fin de run dans l'outil qui les crée.
- Les **limites** de l'inventaire et tout script improvisé (règle 6).

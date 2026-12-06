# ADR 0012 — Commandes `!` : suivies d'après ce que Claude Code en montre, rien n'en étant documenté

- **Statut** : accepté
- **Date** : 2026-12-06

## Contexte

dx montre une icône par tâche en arrière-plan ([ADR 0003](0003-system-process-list.md)). Une commande lancée avec `!` en est une aussi une fois passée en arrière-plan (Ctrl+B, ou une fois son délai dépassé), et on peut vouloir la voir tant qu'elle tourne encore au premier plan. Claude Code la lance lui-même par son outil de shell, sans `tool.call`. Les déclarations disent seulement qu'une ligne `ToolProgress` porte l'appel auquel elle appartient (`tool_use_id`) et qu'une ligne qu'ajoute une commande de la personne entre par la porte `command` de `session.append`. Rien n'y dit l'appel d'une commande `!`, ses lignes ni son fichier de sortie.

Ce que Claude Code montre d'une commande `!` est donc observé, non documenté. Vu à l'écriture de la fonction (décembre 2026), les fichiers de sortie mesurés de nouveau dans Claude Code 2.1.337 :

1. Environ 2 s après le début d'une commande `!` au premier plan, Claude Code dessine sous elle l'indication *ctrl+b to run in background* (`ToolProgress`, `kind: 'background_hint'`), dont le `tool_use_id` finit par `:inner` ; un appel du modèle dessine la même indication avec un identifiant à lui (`toolu_…`). Les déclarations ajoutent que, tant que plusieurs appels au premier plan partagent un même indicateur, il porte l'identifiant du premier : une commande `!` lancée pendant qu'un appel du modèle tourne déjà au premier plan peut ne dessiner aucune indication à elle.
2. Tout appel de shell écrit sa sortie, tant qu'il tourne, dans `b<lettres et chiffres>.output` du dossier des tâches de la session, et le fichier est supprimé à la fin de l'appel, sauf s'il est passé en arrière-plan : une commande `!`, un appel Bash du modèle, et celui d'un sous-agent de même (mesuré : le `sleep 10` d'un sous-agent au premier plan a eu son `b….output` pendant ses dix secondes, puis plus aucun). Le fichier de sortie d'un agent est nommé autrement (`a…`).
3. Une fois la commande terminée ou passée en arrière-plan, Claude Code garde deux lignes : `<bash-input>…</bash-input>`, puis `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`. Passée en arrière-plan, la sortie dit `Command was manually backgrounded by user with ID: <id>. Output is being written to: <chemin>.`, ou, son délai dépassé, `… (ID: <id>). Output is being written to: <chemin>.`
4. Une commande interrompue ne laisse aucune ligne.

Options étudiées :

| Option | Avantages | Inconvénients |
|---|---|---|
| Ne suivre une commande `!` qu'une fois passée en arrière-plan, d'après ses lignes | Le moins d'observations sur lesquelles reposer | Pas d'icône tant qu'elle tourne au premier plan |
| Associer l'indication au `b….output` non suivi le plus récent | Une icône vers 2 s | **Mauvais fichier** dès qu'un autre appel de shell écrit dans le même dossier (observation 2) : un `!sleep 60` silencieux montrait la sortie d'un sous-agent |
| **Associer l'indication au seul fichier qui convient, aucun tant qu'un appel de shell tourne** | Une icône vers 2 s ; jamais la sortie d'une autre commande | Pas d'icône au premier plan tant que Claude ou un sous-agent lance une commande shell, ou qu'une tâche que dx ne suit plus (dx relancé) écrit encore ; la commande apparaît une fois passée en arrière-plan |

## Décision

La troisième option :

- Une indication dont l'identifiant d'appel finit par `:inner` ouvre une attente de 10 s. À chaque rafraîchissement sont listés les fichiers `b….output` du dossier des tâches de la session qu'aucune tâche ne suit, jamais associés, et pas plus anciens que 10 s avant l'indication ; tant qu'un appel d'outil Bash ou PowerShell tourne (compté par les hooks `tool.call` de dx, de la conversation principale et des sous-agents), ou que plus d'un fichier convient, aucun n'est associé. Non associée dans les 10 s, la commande est abandonnée.
- Associée, la commande est suivie comme un shell, son texte inconnu (**commande !**) jusqu'à ce que ses lignes le disent.
- Ses lignes : l'identifiant de la ligne de sortie ne compte que si la même ligne nomme le fichier de sortie de cet identifiant (`…/<id>.output`) ; la sortie d'une commande qui dit `with ID: abc123.` n'est pas une tâche.
- Sa fin : ses lignes, ou son fichier de sortie disparu, vérifié par `$.fs.exists` quand un stat échoue.
- Ce que dx retient des commandes vues (identifiants d'appel, fichiers associés) est borné : les cent plus récents.

## Conséquences

- Chaque règle ci-dessus repose sur des observations : une version ultérieure de Claude Code peut renommer les fichiers, changer le suffixe de l'identifiant d'appel ou le texte des lignes. dx montre alors moins (pas d'icône au premier plan, ou aucune avant une notification), et la page de dx dit que ces détails sont observés, non documentés.
- Une commande `!` lancée pendant que Claude ou un sous-agent lance une commande shell n'a son icône qu'une fois passée en arrière-plan, ou à un rafraîchissement où plus aucun appel de shell ne tourne dans ses 10 premières secondes.
- Le dossier des tâches de la session est cherché sous son identifiant ; là où les shells écrivent sous un autre (observé dans une conversation poursuivie sous un autre identifiant dans le même Claude Code), le dossier n'est connu qu'une fois qu'un résultat de tâche shell ou une ligne de commande `!` y nomme un fichier : jusque-là, une commande `!` n'a son icône qu'une fois passée en arrière-plan.
- À réexaminer quand les déclarations diront les commandes `!`, ou quand l'API listera les tâches en arrière-plan ([ADR 0003](0003-system-process-list.md)).

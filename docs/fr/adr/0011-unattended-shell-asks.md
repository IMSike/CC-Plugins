# ADR 0011 — Sessions sans surveillance : refuser au `tool.check` les questions shell que le mode bypass pose encore

- **Statut** : accepté
- **Date** : 2026-11-29

## Contexte

En mode bypass (`bypassPermissions`), Claude Code soumet encore certaines commandes shell à une personne. Mesuré dans Claude Code 2.1.332, une commande Bash ou Monitor n'est soumise à confirmation dans ce mode que lorsque :

- elle supprime quelque chose que Claude Code ne peut pas vérifier (`rm -rf "$(…)"`, `rm -rf "$X"/`, `rm -rf /`, `~`, `.`, `*`) : la raison commence par `Dangerous rm operation` ;
- Claude Code n'est pas sûr de la lire comme le shell la lira (`echo $((1+`) ;
- une règle `ask` des réglages la couvre (`Bash(git push:*)`) ;
- le blocage des lectures (`permissions.blockReadsOutsideWorkingDirectories`) la couvre ;
- un hook ou un plugin le demande.

Dans une session que personne ne surveille (un sous-agent en arrière-plan, un teammate, une longue exécution autonome), cette question attend une réponse qui ne viendra pas. Claude Code 2.1.332 ne limite l'attente que pour une cause : une suppression qu'il ne peut pas vérifier, demandée dans la boucle principale, est refusée après deux minutes, puis sans dialogue dès que trois de ces questions sont restées sans réponse (vu dans une session, et dans son code : `CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT` le désactive) ; une règle `ask` en est exclue. Ce compte à rebours ne court pas non plus dans tous les cas : le mainteneur a vu une telle question attendre sans, en mode bypass, d'où le script qu'il avait écrit. Le mainteneur avait écrit pour cela un hook de réglages, un script Node sur `PermissionRequest` qui refusait ces questions en mode bypass, en devinant leur cause d'après l'entrée (une liste `permission_suggestions` vide), puisque l'entrée du hook ne la donne pas.

Les plugins du dépôt sont des mods de function hooks sans dépendance d'exécution ([ADR 0001](0001-function-hook-mods.md)) : le script ne peut pas être livré tel quel. Options étudiées, mesurées avec un mod sonde dans Claude Code 2.1.332 :

| Option | Pour | Contre |
|---|---|---|
| Le script comme hook de réglages d'un plugin | Inchangé | Demande Node ; pas un mod |
| Un mod sur `classic.PermissionRequest`, le script porté | Même entrée que le script | **Ne s'exécute jamais** : le mod intégré `cc-plugin-sec-default` de Claude Code fait passer tout évènement `classic.*` devant le plugin d'une personne (*« its classic.PermissionRequest hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it »*) |
| **Un mod sur `tool.check`** | S'exécute pour la session principale et pour les sous-agents, en arrière-plan compris ; `next(e)` est le verdict de Claude Code avec sa `reason`, sa `rule` ou son `setting` : la cause est connue, pas devinée ; un `{ decision: 'deny' }` refuse l'appel avant tout dialogue, le modèle lisant la raison | L'évènement ne donne pas le mode de permission |

Le mode de permission, que `tool.check` ne donne pas, a été cherché ailleurs : `agent.spawn` le donne pour un sous-agent seulement ; `CLAUDE_CODE_SESSION_ATTENDED` (`$.process.hookEnv()`) dit si la session a une personne, pas si la question d'un sous-agent en arrière-plan aura une réponse. Une requête `$.tool.check`, qui n'exécute rien et n'ouvre aucun dialogue, le révèle : une commande qu'aucune règle ne vise, une écriture hors du dossier de travail et un fetch sont autorisés en mode bypass, et soumis à confirmation dans tous les autres modes (default, acceptEdits, auto, plan, dontAsk).

## Décision

Un nouveau plugin, `unattended`, distinct de dx (un autre thème, installé seul). Son unique hook, sur `tool.check` pour `Bash` et `Monitor` :

1. lit le verdict de Claude Code (`next(e)`) ;
2. le transmet tel quel, sauf s'il s'agit d'un `ask` sur un appel sur le point de s'exécuter (avec un `tool_use_id`, jamais la requête d'un plugin) dont la commande est un texte non vide ;
3. pose les trois requêtes témoins ci-dessus ; si elles ne sont pas toutes autorisées, la session n'est pas en mode bypass et le verdict est transmis tel quel ;
4. sinon répond `{ decision: 'deny' }`, quelle que soit la cause, règles `ask`, blocage des lectures, question d'un hook ou d'un plugin compris : en mode bypass, personne ne répond à aucune d'elles. La raison que lit le modèle :
   - pour une suppression que Claude Code ne peut pas vérifier, une commande qu'il ne sait pas lire ou une cause qu'il ne nomme pas : le refus, la raison donnée par Claude Code (qui dit comment réécrire la commande), et la consigne de réécrire la commande plus simplement sans esquiver le contrôle, de poursuivre, et de ne mentionner le refus que si le plugin s'est déclenché à tort ;
   - pour une règle `ask`, le blocage des lectures, un hook ou un plugin : le refus, la cause, et la consigne de ne pas la contourner, de poursuivre le reste et d'indiquer dans le compte rendu final ce qui reste en attente de la personne.
5. garde une ligne par refus dans `denials.jsonl`, dans le dossier de données du plugin (`CLAUDE_PLUGIN_DATA`), les 1 000 plus récentes conservées, sauf si l'option `journal` (`userConfig`, dans `/config`) est désactivée.

Le plugin ne répond jamais `allow`. S'il échoue (une requête rejetée, une erreur du hook), son `.catch` rend le verdict d'en dessous : Claude Code pose sa question, comme sans le plugin.

## Conséquences

- Ni Node, ni hook de réglages : le plugin remplace le script `PermissionRequest` du mainteneur, qui, à côté de lui, n'aurait plus rien à traiter (le plugin refuse avant toute demande de permission).
- Le mode est redéterminé à chaque question (trois requêtes, quelques millisecondes) : un changement de mode pendant la session (`shift+tab`) est suivi. Les questions sont rares en mode bypass : rien n'est demandé sinon.
- Une personne dont les règles autorisent les trois témoins (Bash pour toute commande, Write hors du dossier de travail, WebFetch) est prise pour une session en mode bypass : ses questions restantes sont refusées.
- La réécriture d'une commande par un hook de réglages a lieu avant `tool.check` : un hook `PreToolUse` qui réécrit les commandes (le `rtk git push …` de RTK) peut faire manquer une règle `ask`, avec ou sans ce plugin.
- `cc-plugin-sec-default` et les évènements `classic.*` ne sont pas documentés ; une version ultérieure pourrait laisser le mod d'une personne les entendre, ou changer la formulation des raisons (la cause serait alors lue `other`, et refusée de la même façon).
- À réexaminer si `tool.check` donne le mode de permission, ou si Claude Code en vient à refuser de lui-même, aussitôt, toute question à laquelle personne ne peut répondre.

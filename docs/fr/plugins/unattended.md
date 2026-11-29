# unattended — les sessions que personne ne surveille

[English](../../en/plugins/unattended.md) · **Français**

Installation : `/plugin install unattended@cc-plugins` (après `/plugin marketplace add IMSike/CC-Plugins`). Nécessite Claude Code 2.1.332 ou plus récent. Pourquoi il fonctionne ainsi : [ADR 0011](../adr/0011-unattended-shell-asks.md).

## Refuser les questions shell du mode bypass

- **Effet** : en mode bypass (`--dangerously-skip-permissions`, ou `"defaultMode": "bypassPermissions"`), Claude Code demande encore l'accord d'une personne avant certaines commandes shell (`Bash`, et les commandes de `Monitor`). Personne ne répond dans une session que personne ne surveille. Claude Code 2.1.332 ne refuse de lui-même qu'une suppression qu'il ne peut pas vérifier, après deux minutes sans réponse (et sans demander dès que trois de ces questions sont restées sans réponse), et pas dans tous les cas : une telle question a déjà été vue attendre sans compte à rebours, en mode bypass aussi. Une règle `ask` attend une personne. Le plugin change chacune de ces questions, aussitôt, en un refus que lit le modèle, et la session continue :
  - **suppression que Claude Code ne peut pas vérifier** : `rm`/`rmdir` dont la cible vient d'une substitution (`"$(…)"`, accents graves), d'une variable possiblement vide devant un `/` (`"$X"/`), ou qui supprimerait un dossier système, personnel ou de travail (`/`, `~`, `.`, `*`) ;
  - **commande que Claude Code ne sait pas lire** comme le shell la lira ;
  - **une règle `ask`** de vos réglages (`"permissions": { "ask": ["Bash(git push:*)"] }`) ;
  - **le blocage des lectures** (`permissions.blockReadsOutsideWorkingDirectories`) ;
  - **un hook ou un plugin** qui demande confirmation.

  Pour les deux premières, le modèle lit la raison donnée par Claude Code, qui dit comment réécrire la commande (un chemin littéral, `${X:?}`, la substitution lancée seule d'abord), et il lui est demandé de la réécrire sans esquiver le contrôle, puis de poursuivre. Pour les autres, il lui est demandé de ne pas les contourner, de poursuivre le reste de sa tâche, et d'indiquer dans son compte rendu final ce qui reste à votre approbation.
- **Ce qu'il ne fait jamais** : autoriser quoi que ce soit. Une commande que Claude Code autorise s'exécute comme avant ; une commande refusée ne s'exécute pas. Hors du mode bypass (default, acceptEdits, auto, plan, dontAsk), le plugin ne répond rien : Claude Code vous pose sa question comme avant. Les autres outils (Edit, Write, outils MCP…) et `AskUserQuestion` ne sont pas concernés.
- **Données** : le verdict de Claude Code sur l'appel (`tool.check`), avec sa raison, sa règle ou son réglage. Le mode n'est pas donné aux plugins : à chacune de ces questions, le plugin demande à Claude Code, sans rien exécuter, son verdict sur trois appels (une commande inconnue, une écriture dans votre dossier personnel, un fetch), tous autorisés en mode bypass seulement.
- **Journal** : une ligne JSON par refus (heure, session, sous-agent, dossier, outil, cause, règle ou réglage, commande) dans `denials.jsonl`, dans le dossier de données du plugin (`~/.claude/plugins/data/unattended-cc-plugins/`, conservé d'une mise à jour à l'autre), les 1 000 plus récentes gardées. Rien n'est envoyé nulle part.
- **Implications** :
  - La décision revient à qui a choisi le mode bypass : une suppression que vous auriez approuvée à la main est refusée quand la session tourne en mode bypass, même si vous la regardez. Approuvez-la en lançant la commande vous-même, ou changez de mode (`shift+tab`) avant que Claude la lance.
  - Si vos règles autorisent les trois appels que vérifie le plugin (Bash pour toute commande, Write hors du dossier de travail, WebFetch), il prend toute session pour une session en mode bypass et refuse les questions restantes.
  - Un hook de réglages qui réécrit les commandes avant leur contrôle (le `rtk git push …` de RTK) peut faire manquer une règle `ask` : le plugin ne voit que ce que Claude Code demande encore.
  - Si le plugin échoue (une requête refusée, une erreur), Claude Code pose sa question comme sans lui.
  - Un hook de réglages `PermissionRequest` utilisé dans le même but n'a plus rien à traiter : le plugin refuse avant toute demande de permission.

## Désactiver

- Le journal seul : `/config` > **Journal des refus** désactivé.
- Le plugin entier : `/plugin` > Installed > `unattended` > Disable, ou `claude plugin disable unattended@cc-plugins` ; désinstaller avec `claude plugin uninstall unattended@cc-plugins`. Le journal reste dans le dossier de données tant que vous ne le supprimez pas.

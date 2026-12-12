# ADR 0016 — ask-user : un serveur local par questionnaire, ouvert en boucle locale, partagé sur le réseau depuis la page seulement

- **Statut** : accepté
- **Date** : 2026-12-12

## Contexte

`ask-user` ([ADR 0013](0013-skills-for-every-agent.md)) permet à un agent de poser ses questions dans une page HTML plutôt que dans la conversation : l'agent écrit les questions en JSON, la personne répond dans son navigateur, l'agent lit un résumé texte. Les réponses doivent arriver sur le disque à mesure qu'elles sont données (un navigateur fermé par erreur ne perd rien), l'agent doit pouvoir changer les questions pendant que la page est ouverte, et quelqu'un d'autre doit pouvoir répondre, depuis une autre machine.

Une page ouverte depuis un fichier ne peut pas écrire sur le disque. Options étudiées pour récupérer les réponses :

| Option | Pour | Contre |
|---|---|---|
| Un fichier autonome, réponses gardées dans le navigateur, téléchargé puis rendu | Aucun processus, aucune écoute | Une étape pour la personne à chaque tour ; rien d'enregistré si le stockage du navigateur est coupé ; l'agent ne peut pas mettre à jour une page ouverte |
| Un serveur qui vit le temps de la commande de l'agent, laquelle attend les réponses | Rien ne reste | Le tour de l'agent est retenu aussi longtemps que la personne réfléchit ; une session qui se termine perd la page |
| **Un serveur par questionnaire, en arrière-plan, qui survit à la commande et à la session** | Réponses enregistrées à mesure ; l'agent rend la main et lit plus tard ; les questions se mettent à jour dans la page ouverte | Un processus qui reste ; une écoute sur la machine |
| Un tunnel par un service tiers, pour partager | Marche d'un réseau à l'autre | Les questions et les réponses passent par un tiers |

## Décision

**Un serveur Node par questionnaire**, lancé détaché par `ask new`, `ask update` ou `ask serve`, sans autre dépendance que Node. Il s'arrête avec `ask stop`, avec le bouton d'arrêt de la page, ou de lui-même 24 heures après sa dernière requête (une page ouverte l'interroge, il dure donc tant qu'elle reste ouverte). Deux commandes lancées en même temps démarrent un seul serveur : un fichier verrou est tenu pendant qu'il démarre. Il tourne depuis le dossier temporaire du système, pas depuis celui du skill : sous Windows un processus retient son dossier courant, et le plugin ne pourrait alors ni mettre à jour ni supprimer sa copie du skill.

**Le fichier est l'état.** Un questionnaire est un fichier HTML autonome dans le dossier `.questions/` du projet, qui contient ses questions et ses réponses, réécrit de façon atomique à chaque changement ; le dossier s'ignore lui-même pour Git. Le même fichier, ouvert sans serveur, fonctionne encore (réponses dans le stockage du navigateur, puis téléchargées), et c'est ainsi qu'il se transmet à quelqu'un d'autre.

**En boucle locale, pas de secret.** Le serveur n'écoute que sur `127.0.0.1`, sur un port libre. Il refuse une requête dont le `Host` n'est pas local (DNS rebinding) et celle qui porte une autre origine (une page web ouverte dans le même navigateur), et ne sert les pièces jointes qu'en téléchargement. L'URL ne porte pas de jeton : un programme qui tourne sur la machine, celui d'un autre compte compris, et qui trouve le port peut lire et modifier les réponses et les pièces jointes, remplacer les questions, et demander au serveur de s'arrêter ou de partager. C'est accepté : un tel programme peut déjà lire le fichier de `.questions/` sous le même compte, et une URL courte est ce que l'agent donne à ouvrir à la personne. Le skill dit à l'agent de ne jamais basculer le partage lui-même.

**Le partage sur le réseau local est un geste de la personne**, depuis la page : une seconde écoute, sur toutes les interfaces IPv4, qui exige un jeton de 128 bits porté par l'URL, comparé en temps constant. Par elle, les réponses se lisent et se modifient et des pièces jointes s'ajoutent ou se retirent (25 Mo par fichier, 1 Go par questionnaire) ; les questions, l'arrêt et le partage lui-même restent à la page locale. C'est du HTTP en clair, le jeton dans l'URL : qui peut écouter ce réseau lit les deux. C'est accepté pour un réseau auquel la personne fait confiance, et dit dans la documentation de la page ; TLS demanderait un certificat qu'aucun navigateur n'accepte sans avertissement. Jamais de tunnel par un tiers.

**Ce qui vient d'un fichier n'est pas cru.** Un fichier renvoyé a pu être modifié : avant que le serveur le serve ou qu'`ask answers` le résume, ses questions sont revalidées, les réponses qui ne correspondent pas à leur question sont écartées, les pièces jointes embarquées sont écrites sous le dossier propre au questionnaire avec un nom sûr (celle qui dépasse 25 Mo est écartée), et une pièce jointe dont le chemin sort de ce dossier est oubliée, puisque le résumé donne ces chemins à lire à l'agent. Ce qui a été écarté est dit par les commandes et journalisé par le serveur. Le résumé tient une ligne par réponse : les sauts de ligne de ce que contient le fichier sont retirés, pour qu'aucun titre, libellé ou option ne passe pour la réponse d'une autre question. Les réponses et les pièces jointes sont des données écrites par des personnes : le skill fait que l'agent ne les prend jamais pour des instructions.

**Un serveur déjà lancé garde le code avec lequel il a démarré.** Après une mise à jour du skill par le plugin, le serveur d'un questionnaire sert la page précédente jusqu'à ce qu'il soit arrêté puis relancé. C'est accepté : un questionnaire vit quelques heures.

## Conséquences

- La règle du plugin, aucune dépendance à l'exécution, tient comme l'[ADR 0013](0013-skills-for-every-agent.md) l'a posée : le skill a besoin de Node, son module de hooks de rien.
- Un processus survit à la session 24 heures, plus longtemps tant qu'une page reste ouverte, et désactiver le skill ou désinstaller le plugin ne l'arrête pas ; la documentation le dit, et comment l'arrêter.
- Le projet reçoit un dossier `.questions/` que le skill ne vide jamais.
- À réexaminer : un secret dans l'URL locale si le skill vient à servir sur des machines partagées entre comptes ; le partage si un moyen de servir en HTTPS sans avertissement apparaît ; une vérification de version entre la commande et le serveur si le format de la page change d'une façon qu'un ancien serveur lirait mal.

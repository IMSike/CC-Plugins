---
name: altitude
description: Remonte d'une tâche vers le résultat qu'elle sert, propose trois niveaux d'ambition (jusqu'au mécanisme durable) et liste ce qui manque pour que l'agent travaille sans l'humain dans la boucle, avant validation.
disable-model-invocation: true
argument-hint: "<tâche>"
---

# Altitude

Tâche : $ARGUMENTS

Le but est de raisonner sur le **résultat** que cette tâche sert, pas seulement sur la tâche : par exemple « garder l'application sans crash » plutôt que « corriger ce crash ».

## Étape 1 : remonter

Parcours rapidement le contexte disponible (fichiers, données, documents). Puis réponds :

- À quoi sert le livrable ? Qui l'utilise, pour décider ou faire quoi ?
- Que se passe-t-il ensuite ? Et après ?
- Quel est le résultat durable visé derrière tout ça ?

Signale ce que tu supposes sur l'organisation ou les intentions : ce sont des hypothèses, pas des faits.

Si la tâche est créative, ou réellement bornée sans résultat au-delà d'elle, dis-le et propose de rester au niveau 1. L'altitude sert le travail orienté résultat. Un bon indice qu'elle s'applique : ce travail donnerait d'ordinaire lieu à des réunions.

## Étape 2 : trois niveaux

1. **La tâche telle que demandée** : ce qu'elle produit et sa limite (souvent : elle arrive trop tard ou traite un symptôme).
2. **Le niveau au-dessus** : un livrable qui sert directement la décision ou l'action suivante.
3. **Le mécanisme** : un dispositif qui atteint le résultat de façon durable et rend la tâche d'origine inutile ou automatique. Il doit rester à portée : pas « faire gagner de l'argent à l'entreprise ».

Pour chaque niveau, en quelques lignes :
- ce qu'il produit ;
- l'effort estimé ;
- les risques ;
- **comment savoir qu'il fonctionne**, avec un juge extérieur : validation contre l'historique, mesure de l'effet, fonctionnement en parallèle de l'existant pendant une période.

## Étape 3 : sortir l'humain de la boucle

Pour le niveau 3, liste ce qui manque pour que l'agent puisse le faire tourner seul :
- **Accès** : données, systèmes, environnements de reproduction ou de test.
- **Boucle de retour** : comment l'effet est mesuré et réinjecté.
- **Décisions humaines** qui restent nécessaires, et à quelle fréquence.

Sépare ce que l'agent peut mettre en place maintenant de ce qui demande une action de l'utilisateur.

## Étape 4 : choisir

Recommande un niveau et justifie ce choix en deux ou trois phrases, puis **arrête-toi et attends le choix de l'utilisateur**. Ne construis rien avant.

## Après le choix

Réalise le niveau choisi. Pour le niveau 3, construis la plus petite version qui fonctionne, puis valide-la contre l'historique disponible avant de la présenter. Termine par ce qui reste à brancher pour la rendre durable.

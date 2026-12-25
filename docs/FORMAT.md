# Format `.coffre`, version 01

Ce document suffit pour écrire un autre programme capable de lire un coffre.
Les entiers sont non signés et petit-boutistes (*little-endian*), sauf mention contraire.

## Vue d'ensemble

| Position | Contenu |
|---|---|
| 0 – 83 | En-tête : paramètres du mot de passe |
| 512 – 567 | Emplacement A : où se trouve le sommaire |
| 1024 – 1079 | Emplacement B : idem |
| 4096 – … | Données chiffrées et sommaires, dans un ordre quelconque |

Le reste des 4096 premiers octets vaut zéro et n'est pas interprété. Des octets sans usage (fichiers supprimés,
anciens sommaires) peuvent se trouver entre les données.

## En-tête (84 octets)

| Position | Taille | Contenu |
|---|---|---|
| 0 | 8 | `COFFRE01` en ASCII |
| 8 | 1 | Fonction de dérivation : `1` = Argon2id version 1.3 |
| 9 | 1 | Parallélisme |
| 10 | 2 | Zéro |
| 12 | 4 | Nombre de passes |
| 16 | 4 | Mémoire, en Kio |
| 20 | 32 | Sel |
| 52 | 32 | Engagement |

Valeurs actuelles : 4 passes, 131072 Kio (128 Mio), parallélisme 1.

## Clés

```
racine      = Argon2id(mot de passe en UTF-8 après normalisation NFKC, sel, paramètres, 32 octets)
engagement  = HKDF-SHA256(racine, sel vide, "coffre/1/commitment", 32 octets)
clé sommaire = HKDF-SHA256(racine, sel de l'emplacement, "coffre/1/index", 32 octets)
```

Si l'engagement calculé diffère de celui de l'en-tête, le mot de passe est faux (ou l'en-tête abîmé).

## Emplacement (56 octets)

| Position | Taille | Contenu |
|---|---|---|
| 0 | 8 | Numéro de version du contenu |
| 8 | 8 | Position du sommaire chiffré |
| 16 | 4 | Longueur du sommaire chiffré |
| 20 | 4 | Zéro |
| 24 | 32 | Sel, tiré au hasard à chaque enregistrement |

La version *n* s'écrit à la position `512 × (1 + n mod 2)`. Un emplacement rempli de zéros n'a jamais servi.
On retient le plus grand numéro dont le sommaire se déchiffre.

## Sommaire

AES-256-GCM, avec la clé du sommaire, un nonce de 12 octets nuls (la clé ne sert qu'une fois), et comme données
associées les 84 octets de l'en-tête suivis des 56 octets de l'emplacement.
Le résultat est du JSON en UTF-8, complété par des espaces jusqu'à un multiple de 4096 octets :

```json
{
  "version": 1,
  "compress": false,
  "entries": [
    { "path": "Photos", "mtime": 1700000000000 },
    { "path": "Photos/a.jpg", "mtime": 1700000000000, "size": 2500000, "offset": 4096, "key": "base64…", "chunks": [1000, 900, 500] }
  ]
}
```

- Une entrée sans `size` est un dossier. Le dossier parent de chaque entrée est toujours présent.
- `mtime` est en millisecondes depuis 1970, `size` est la taille d'origine, `offset` la position du premier bloc.
- `chunks` donne la longueur stockée de chaque bloc. Il n'est présent que si le fichier est compressé.
- `compress` indique seulement s'il faut compresser les prochains ajouts.

## Fichiers

Chaque fichier a sa propre clé aléatoire de 32 octets. Il est découpé en blocs de 1 Mio (1048576 octets) avant
compression ; un fichier vide a un bloc vide. Les blocs se suivent sans séparation, chacun chiffré en AES-256-GCM
sans données associées, avec ce nonce de 12 octets :

| Position | Taille | Contenu |
|---|---|---|
| 0 | 7 | Zéro |
| 7 | 4 | Numéro du bloc à partir de 0, **gros-boutiste** |
| 11 | 1 | `1` pour le dernier bloc, sinon `0` |

La longueur stockée d'un bloc est celle de ses données plus 16 (étiquette GCM). Si `chunks` est présent et que les
données déchiffrées sont plus courtes qu'attendu, elles sont compressées en DEFLATE brut (RFC 1951).

## Écriture

1. Écrire les nouveaux blocs puis le nouveau sommaire après tout ce qu'utilise la version actuelle ; synchroniser.
2. Écrire l'emplacement de la version *n + 1* ; synchroniser.

Une coupure à n'importe quel moment laisse la version *n* intacte. Le changement de mot de passe et le nettoyage
réécrivent un fichier complet, qui remplace l'ancien d'un seul coup.

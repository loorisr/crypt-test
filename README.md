# Coffre

Un coffre de fichiers chiffré, dans un seul fichier `.coffre`.

| | Lire | Créer et modifier |
|---|---|---|
| Application Windows et Linux | oui | oui |
| Navigateur (PC, Android, iPhone) | oui | non |

Les fichiers s'ouvrent **dans** l'application, déchiffrés en mémoire : images, PDF, texte, audio, vidéo.
Rien n'est envoyé sur Internet. Les archives ZIP (y compris protégées), 7z, RAR, TAR et leurs variantes s'ouvrent de
la même façon et peuvent être copiées dans un coffre.

## Utilisation

- **Application :** créer un coffre, puis ajouter des fichiers avec le bouton ou en les déposant dans la fenêtre.
  Chaque changement est enregistré tout de suite.
- **Navigateur :** ouvrir la page, choisir le fichier. Elle fonctionne ensuite hors ligne et peut être ajoutée à l'écran
  d'accueil. Elle doit être servie en HTTPS (ou depuis `localhost`), sans quoi le navigateur bloque le chiffrement.
- La compression se choisit à la création et se change dans le menu « … ». Elle est ignorée quand elle n'apporte rien.
- Le coffre se verrouille après 5 minutes sans activité, et à la mise en veille (application).
- L'espace des fichiers supprimés est récupéré automatiquement au-delà d'un certain volume, ou depuis le menu « … ».

**Sans le mot de passe, le contenu est perdu.** Garde aussi une copie du coffre ailleurs.

## Ce qui est protégé, et ce qui ne l'est pas

Protégé : le contenu, les noms, les dossiers, les dates et la taille de chaque fichier. Toute modification du coffre est
détectée.

L'application n'écrit jamais de donnée déchiffrée sur le disque, sauf avec « Exporter en clair ». Un test le vérifie
(voir plus bas). Ces points restent hors de son contrôle :

- **Mémoire copiée sur le disque par le système** (fichier d'échange, veille prolongée). Parade : chiffrer le disque avec
  BitLocker ou LUKS.
- **Fichiers d'origine.** Ils restent en clair là où ils étaient. Les supprimer ne les efface pas toujours vraiment.
- **Fichiers exportés**, et tout ce que les autres programmes en font.
- **Aperçu de la page** gardé par le téléphone dans la liste des applications. La page se masque quand elle passe en
  arrière-plan, mais rien ne garantit que ce soit toujours à temps. Un onglet de navigation privée est plus sûr.
- **Appareil infecté**, ou extension de navigateur ayant accès à toutes les pages.
- **Hébergement de la page web.** Celui qui la sert pourrait la modifier. L'application de bureau n'a pas ce risque.
- **Taille totale** du coffre, visible, et remplacement par une ancienne copie, qui n'est pas détecté.

Le format n'a pas été audité par un tiers. Il n'y a pas de volume caché comme dans VeraCrypt.

## Format

AES-256-GCM, Argon2id (128 Mio, 4 passes), HKDF-SHA256. La description complète est dans
[docs/FORMAT.md](docs/FORMAT.md) : elle suffit pour écrire un autre lecteur.

## Développement

Il faut Node.js 22.18 ou plus récent.

```sh
npm ci
npm test              # format, coupures de courant, fichiers abîmés, écriture sur disque
npm run dev           # page web
npm start             # application de bureau
npm run build         # page web dans dist/, prête à être hébergée
npm run pack:linux    # AppImage dans release/
npm run pack:win      # installateur et ZIP, à lancer sous Windows
```

La page web est publiée sur GitHub Pages à chaque envoi sur `main` (dans les réglages du dépôt : *Settings → Pages →
Source : GitHub Actions*).

Recherche de données déchiffrées sur le disque (Linux, avec Playwright) :

```sh
node e2e/leak.mjs desktop dossier-de-fichiers   # ou : web
node e2e/leak.mjs control dossier-de-fichiers   # témoin : doit trouver des traces
```

| Dossier | Contenu |
|---|---|
| `src/core` | Format, chiffrement, lecture et écriture du coffre |
| `src/archive` | ZIP, 7z et autres |
| `src/media` | Lecture audio et vidéo sans fichier temporaire |
| `src/ui` | Interface |
| `desktop` | Application de bureau (Electron) |

Bibliothèques : hash-wasm (MIT), pdf.js (Apache-2.0), zip.js (BSD-3), mediabunny (MPL-2.0), 7-Zip via 7z-wasm (LGPL et
licence unRAR), Electron (MIT).

# Coffre

Un coffre de fichiers chiffré, dans un seul fichier `.coffre`.

| | Lire | Créer | Modifier |
|---|---|---|---|
| Application Windows et Linux | oui | oui | oui |
| Navigateur (PC, Android, iPhone) | oui | oui | non |

Les fichiers s'ouvrent **dans** l'application, déchiffrés en mémoire : images, PDF, texte, audio, vidéo.
Rien n'est envoyé sur Internet. Les archives ZIP (y compris protégées), 7z, RAR, TAR et leurs variantes s'ouvrent de
la même façon et peuvent être copiées dans un coffre.

## Installer l'application

- **Windows 10 et 11 :** lancer `Coffre_…_x64-setup.exe`, ou directement `coffre.exe`, qui ne demande pas d'installation.
  L'application n'est pas signée : Windows affiche un avertissement au premier lancement.
- **Ubuntu 22.04, Debian 12 et plus récents :** `sudo apt install ./Coffre_…_amd64.deb`

Elle pèse quelques mégaoctets, car elle utilise le moteur web du système : WebView2 sous Windows (fourni avec
Windows 11, ajouté par l'installateur s'il manque) et WebKitGTK sous Linux.

## Utilisation

- **Application :** créer un coffre, puis ajouter des fichiers avec le bouton ou en les déposant dans la fenêtre.
  Chaque changement est enregistré tout de suite.
- **Navigateur :** ouvrir la page, choisir le fichier. Elle fonctionne ensuite hors ligne et peut être ajoutée à l'écran
  d'accueil. Elle doit être servie en HTTPS (ou depuis `localhost`), sans quoi le navigateur bloque le chiffrement.
  « Créer un coffre » chiffre les fichiers choisis dans la page, relit le résultat pour le vérifier, puis propose de
  l'enregistrer. Pour y ajouter des fichiers ensuite, il faut l'application.
- L'**entropie** affichée sous un nouveau mot de passe estime le nombre d'essais nécessaires pour le trouver, en commençant
  par le plus probable : mots français, prénoms, mots de passe connus, dates, suites de touches. Elle est calculée sur
  place. Vise au moins 55 bits : cinq mots tirés au hasard.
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
  Un téléphone peut aussi en faire une copie temporaire quand on les choisit dans le navigateur.
- **Fichiers exportés**, et tout ce que les autres programmes en font.
- **Aperçu de la page** gardé par le téléphone dans la liste des applications. La page se masque quand elle passe en
  arrière-plan, mais rien ne garantit que ce soit toujours à temps. Un onglet de navigation privée est plus sûr.
- **Extraits envoyés à Microsoft ou à ta distribution en cas de plantage**, si l'envoi de rapports est activé dans le
  système.
- **Appareil infecté**, ou extension de navigateur ayant accès à toutes les pages.
- **Hébergement de la page web.** Celui qui la sert pourrait la modifier. L'application de bureau n'a pas ce risque.
- **Taille totale** du coffre, visible, et remplacement par une ancienne copie, qui n'est pas détecté.

Le format n'a pas été audité par un tiers. Il n'y a pas de volume caché comme dans VeraCrypt.

## Format

AES-256-GCM, Argon2id (128 Mio, 4 passes), HKDF-SHA256. La description complète est dans
[docs/FORMAT.md](docs/FORMAT.md) : elle suffit pour écrire un autre lecteur.

## Développement

Il faut Node.js 22.18 ou plus récent, et [Rust](https://rustup.rs). Pour l'application, il faut aussi les
[bibliothèques demandées par Tauri](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm test              # format, coupures de courant, fichiers abîmés, écriture sur disque
npm run dev           # page web
npm start             # application de bureau
npm run build         # page web dans dist/, prête à être hébergée
npm run pack          # paquet .deb ou installateur Windows, dans desktop/target/release/bundle/
```

La page web est publiée sur GitHub Pages à chaque envoi sur `main` (dans les réglages du dépôt : *Settings → Pages →
Source : GitHub Actions*).

Les tests qui suivent pilotent la vraie application, sous Linux et Windows. GitHub les lance à chaque envoi, puis
construit les paquets, à télécharger en bas de la page de l'exécution (*Actions → Tests → Artifacts*).

```sh
npx tauri build --no-bundle --features e2e   # application pilotable, à ne pas distribuer
node e2e/desktop.mjs                         # tout ce que l'application sait faire
node e2e/leak.mjs desktop                    # cherche des données déchiffrées sur le disque
node e2e/leak.mjs control                    # témoin : page web ordinaire, doit trouver des traces
npm run build && node e2e/leak.mjs web       # la page web, avec Playwright (Linux)
npm run build && node e2e/web.mjs            # création d'un coffre et mise à jour de la page web, avec Playwright
```

| Dossier | Contenu |
|---|---|
| `src/core` | Format, chiffrement, lecture et écriture du coffre |
| `src/archive` | ZIP, 7z et autres |
| `src/media` | Lecture audio et vidéo sans fichier temporaire |
| `src/ui` | Interface |
| `desktop` | Application de bureau (Tauri) |
| `desktop/files` | Écriture du coffre et des exports sur le disque |
| `e2e` | Tests de la vraie application et recherche de fuites |

Bibliothèques : hash-wasm (MIT), pdf.js (Apache-2.0), zip.js (BSD-3), mediabunny (MPL-2.0), 7-Zip via 7z-wasm (LGPL et
licence unRAR), Tauri et rfd (MIT ou Apache-2.0), listes de mots de zxcvbn-ts (MIT ; mots français tirés
d'OpenSubtitles 2024 via OPUS, ODC-BY ; mots de passe courants de Mark Burnett ; liste diceware de l'EFF).

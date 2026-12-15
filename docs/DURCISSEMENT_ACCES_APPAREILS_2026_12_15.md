# Durcissement de l'accès aux appareils et étiquette de récupération (15/12/2026)

Branche `claude/eager-pasteur-yucdhh`. Serveur seulement : **aucun firmware modifié, rien flashé, rien déployé**. Fusionner dans `main` = déployer (Vercel).

## 1. Contexte : l'utilisateur qui perd sans cesse l'accès à ses écrans

- Le serveur ne voit jamais la MAC d'un téléphone (elle ne sort pas du réseau local, aucun navigateur ne l'expose, un iPhone en change par réseau). La MAC enregistrée est celle de l'**ESP**.
- Le seul lien téléphone ↔ écrans est le cookie `esp_session`, propre à CHAQUE navigateur : Snapchat, Messenger, Safari, Brave ont chacun le leur. Appairé dans le navigateur intégré de Snapchat, puis revenu par un lien Messenger ⇒ cookie absent ⇒ « aucun écran ». Le lien serveur appareil ↔ profil reste intact.
- Les filets du 04/11 (`LIAISON_DURABLE_ET_RATTRAPAGE_2026_11_04.md`) vivent dans le même stockage que le cookie : inopérants quand on change d'application. La télémétrie `stat:sesslost:*` ne voit pas ce cas (elle exige que le navigateur se souvienne d'un appairage).

**Solution retenue (aucun code) : une étiquette collée sur la carte** avec son code d'appairage (et le QR de `https://proof-of-draw.vercel.app/onboard?code=XXXXXXXX`). Scannée ou tapée depuis n'importe quel navigateur, elle rend le profil propriétaire et tous ses écrans (`/api/onboard`, comportement existant). Sécurité équivalente au mot de passe Wi-Fi collé sous une box : il faut être devant la carte ; « Régénérer le code » (Mon profil → Gérer → Accès) l'invalide.

Pour que l'étiquette soit une vraie clé, il fallait que le code reste secret et ne disparaisse pas : d'où les corrections ci-dessous.

## 2. Failles corrigées

| # | Faille | Correction | Fichiers |
|---|---|---|---|
| 1 | **`/api/register` rendait le code d'appairage à quiconque envoyait la MAC d'une carte**, même appairée. La MAC circule en clair dans chaque trame Wi-Fi ; code ⇒ `/api/onboard` ⇒ profil du propriétaire et tous ses écrans. | Carte rattachée à quelqu'un (`artistId` ou `artistName`) : register rend un **jeton machine** dérivé (HMAC du secret serveur, domaine `pod-device-token-v1`, même format : 8 caractères de l'alphabet des codes). Carte libre : le vrai code (elle l'affiche en QR). | `lib/deviceToken.ts`, `app/api/register/route.ts` |
| 2 | **`/api/onboard` en mode « adresse MAC » ouvrait le profil d'une carte appairée.** | Mode MAC refusé (403) pour une carte appairée ; il ne sert plus qu'à appairer une carte libre. | `app/api/onboard/route.ts` |
| 3 | Code d'appairage tiré par `Math.random` (prévisible). | `crypto.getRandomValues`, octet & 31 sur 32 symboles (sans biais), 40 bits. | `lib/deviceToken.ts`, `lib/deviceStore.ts` |
| 4 | La clé `pair:{code}` d'une carte appairée expirait après 90 j : la présence (pull, mesures) ne réécrit que `device:{id}`, donc une carte qui ne redémarrait pas perdait son code (étiquette inutilisable). | Carte appairée : `pair:{code}` sans expiration (comme `mac:`). Toujours retirée par `rotatePairCode`, `releaseDevice`, `deleteDevice`. | `lib/deviceStore.ts` |

`/api/sensor` (seule route où une carte présente son code) accepte le vrai code **ou** le jeton : aucune carte n'est cassée, celles enregistrées avant le déploiement continuent avec le code qu'elles ont en mémoire.

## 3. Compatibilité firmware (lue dans le code, non essayée sur carte)

- Les firmwares ne se servent du `pairCode` reçu que pour : l'afficher en QR quand la carte n'est **pas** appairée (vrai code, inchangé), l'envoyer à `/api/sensor` (jeton accepté), la commande série `ONBOARD` du BWR.
- Les décodeurs R4 exigent 8 caractères de l'alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` : le jeton les respecte (testé contre le texte du sketch R4 e-ink 2,9″).
- **Régression assumée** : `ONBOARD` sur une carte **déjà appairée** affiche désormais le jeton, inutilisable pour retrouver l'accès. Le code se lit dans Mon profil → Gérer → Accès (propriétaire) ou dans Redis (`device:{id}`, champ `pairCode`) côté exploitant.

## 4. Coût Redis

0 commande de plus : le jeton est un HMAC local ; la clé `pair:` est écrite par la même commande qu'avant, sans `EX`.

## 5. Preuves

- `tests/deviceAccessHardening.test.ts` (9) : format et déterminisme du jeton, séparation secret/appareil/code, refus des faux, code aléatoire cryptographique, garde-fous statiques de `register`, `sensor`, `onboard` et `deviceStore`. `tests/sensor.test.ts` adapté (ordre des contrôles inchangé).
- `npx tsc --noEmit` propre. Suite complète : 1 572 tests, 72 échecs **identiques à ceux de `main`** (harnais firmware sans chaîne Arduino dans l'espace de travail).
- **Non prouvé** : comportement sur carte réelle après déploiement (register → jeton → mesure DHT22 acceptée). À observer : la prochaine mesure de `dev_T46HBXG1` après un redémarrage doit répondre 200 dans son journal (« Gérer » → Journal).

## 6. Hors de portée (préexistant, documenté)

L'identité d'une carte reste sa MAC déclarée, sans preuve de possession (`CHANTIER_VALIDATION_REELLE.md` § modèle de menace) : quelqu'un qui connaît la MAC peut toujours ré-enregistrer la carte (écrans, version déclarée) et, pendant les 48 h où une carte neuve n'est pas appairée, lire son code et l'appairer avant son propriétaire. Corriger cela exige une signature du firmware à l'enregistrement (lot identité).

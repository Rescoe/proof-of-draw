// lib/deviceToken.ts
// Code d'appairage et jeton MACHINE d'un appareil (15/12/2026).
//
// Faille corrigée : /api/register répondait le code d'appairage à QUICONQUE envoyait l'adresse MAC de la carte. Or la MAC n'est pas secrète
// (elle circule en clair dans chaque trame Wi-Fi de la carte) et le code d'une carte appairée ouvre le PROFIL de son propriétaire, avec tous
// ses écrans (/api/onboard). Une fois la carte rattachée à quelqu'un, register rend donc ce JETON à la place du code :
//   • même format (8 caractères de l'alphabet des codes) : les firmwares le rangent dans leur variable `pairCode` sans rien changer ;
//   • accepté par /api/sensor (seule route où une carte présente son code) ;
//   • REFUSÉ par /api/onboard (aucune clé pair:{jeton}) : il ne donne aucun accès au profil.
// Dérivé du secret serveur (HMAC, préfixe de domaine) : rien de stocké, 0 commande Redis ; il change si le code est régénéré.
// Conséquence assumée : la commande série ONBOARD d'une carte DÉJÀ appairée affiche ce jeton, inutilisable pour retrouver l'accès
// (le code se relit dans Mon profil → Gérer → Accès, ou côté exploitant dans Redis).
// Module PUR : le secret est passé par l'appelant.

/** 32 symboles sans ambiguïté visuelle (ni 0/O, ni 1/I) : un octet & 31 tombe uniformément dessus (aucun biais). */
export const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DOMAIN = "pod-device-token-v1";

function toCode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += PAIR_ALPHABET[bytes[i] & 31];
  return out;
}

/** Nouveau code d'appairage : aléa CRYPTOGRAPHIQUE (le code est une clé d'accès au profil ; Math.random est prévisible). 40 bits. */
export function randomPairCode(): string {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return toCode(b);
}

/** Jeton machine d'une carte : HMAC-SHA256(secret, domaine:deviceId:code), 8 premiers octets projetés sur l'alphabet. */
export async function deviceToken(deviceId: string, pairCode: string, secret: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${DOMAIN}:${deviceId}:${pairCode}`));
  return toCode(new Uint8Array(mac));
}

/** La carte est-elle rattachée à quelqu'un ? Même règle que le TTL long (lib/deviceStore.ts) et que /api/sensor : son code ouvre alors un profil. */
export function isOwned(d: { artistId?: string; artistName?: string }): boolean {
  return !!(d.artistId || d.artistName);
}

function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface CodedDevice { deviceId: string; pairCode: string; artistId?: string; artistName?: string }

/** Valeur du champ `pairCode` de la réponse de /api/register : le vrai code tant que la carte n'appartient à personne (elle l'affiche en QR), le jeton ensuite. */
export async function registerPairCodeField(d: CodedDevice, secret: string): Promise<string> {
  return isOwned(d) ? deviceToken(d.deviceId, d.pairCode, secret) : d.pairCode;
}

/** /api/sensor : la carte présente le jeton (register récent) ou le vrai code (enregistrée avant ce correctif, ou pas encore appairée). */
export async function acceptsDeviceCredential(d: CodedDevice, presented: string, secret: string): Promise<boolean> {
  if (typeof presented !== "string" || presented.length === 0 || presented.length > 16 || !d.pairCode) return false;
  if (sameCode(presented, d.pairCode)) return true;
  return sameCode(presented, await deviceToken(d.deviceId, d.pairCode, secret));
}

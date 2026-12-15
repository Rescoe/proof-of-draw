// lib/deviceStore.ts
// Persistance via Upstash Redis (Vercel KV)
// TTL 48h natif Redis — pas de setInterval, pas de cleanup serveur
// Toutes les fonctions sont async

import { redis } from "@/lib/redis";
import { decrementDeviceCount, incrementDeviceCount } from "@/lib/rateLimit";
import type { SceneCapability } from "@/lib/scene/spec";
import { generateLinkCode, type LinkCodeStatus } from "@/lib/linkCode";
import { isSensorScreens, measureKindsOf, type MeasureKind } from "@/lib/measures";
import { chosenPublicKinds } from "@/lib/measurePrivacy";
import { fixedWorksScreensOf } from "@/lib/fixedWorks";
import { participatesInVoteNetwork } from "@/lib/voteCapability";
import { summarizePool, type PoolSummary } from "@/lib/electorate";
import { isValidatorNode, type VoteCap } from "@/lib/voteCapability";
import { isResponsiveVoter } from "@/lib/quorumResponsive";
import { isOwned, randomPairCode } from "@/lib/deviceToken";

export interface Device {
  deviceId:   string;
  mac:        string;   // sensible — jamais exposé publiquement
  screens:    string[];
  firmware:   string;
  artistName?: string;              // rétrocompat — remplacé par ArtistProfile.displayName
  deviceName?: string;             // nom humain de l'appareil (distinct du nom d'artiste)
  missedVotes?: number;            // candidats expirés sans son vote alors qu'il était actif et capable de voter (lib/quorumHealth.ts) ; au-delà du seuil il ne compte plus dans le quorum
  lastVoteAt?: number;             // dernier vote enregistré
  timezone?: string;               // fuseau IANA choisi par le propriétaire (heure du cartel et des mesures) ; absent = Europe/Paris
  measuresPublic?: boolean;        // mesures (capteurs) visibles dans la vue réseau et l'historique public ; absent ou true = PUBLIQUES (défaut), false = privées (le propriétaire décoche)
  measuresPublicKinds?: string[];   // grandeurs PUBLIQUES choisies par le propriétaire (liste blanche, lib/measurePrivacy.ts) ; absent = défaut du registre (température et humidité). Sans effet si measuresPublic === false.
  artistId?:  string;              // lien vers ArtistProfile
  pairCode:   string;   // sensible — jamais exposé publiquement
  lastSeen:   number;
  lastPing:   number;
  framesSent: number;
  createdAt:  number;

  // ── Axe 2 : ESP en prêt public ──────────────────────────────────────────────
  publicMode?: boolean;             // toggle manuel : l'ESP est disponible pour d'autres artistes
  lastFrameReceivedAt?: number;     // mis à jour sur /api/ack-frame
  publicKey?: string;               // clé publique ED25519 hex 64 chars (firmware v2+)

  // ── Pont ANA : réception d'œuvres modérées côté ANA (célébrations de burn,
  // dessins normies spontanés) — toggle manuel, indépendant de publicMode.
  acceptsAnaArt?: boolean;

  // ── Conversion inter-écrans : écrans de CE device (sous-ensemble de `screens`)
  // qui acceptent de recevoir des dessins conçus pour un AUTRE type d'écran,
  // convertis à la volée (lib/screenConvert.ts). Réglage par écran, pas par ESP.
  // ABSENT (jamais réglé) = TOUS les écrans du device acceptent (activé par défaut,
  // y compris pour les ESP nouvellement appairés) ; dès le premier basculement
  // la liste devient explicite. Toujours lire via convertedScreensOf().
  acceptsConvertedScreens?: string[];

  // ── Œuvres fixes (29/10/2026, lib/fixedWorks.ts) : écrans de CE device qui affichent des œuvres fixes. ABSENT = tous sauf les écrans dynamiques (TFT, OLED : animations seulement par défaut). Toujours lire via fixedWorksScreensOf().
  fixedWorksScreens?: string[];

  // ── scene-v1 : capacité d'animation locale déclarée par le firmware à l'enregistrement
  // (contrat ANA↔PoD note 37 §6). ABSENT = pas de scene-v1 → l'appareil reçoit toujours une frame fixe.
  // Ne s'applique qu'à l'écran oled096 / tft18 du device ; les e-ink ne reçoivent jamais de scène.
  sceneCapability?: SceneCapability;

  // ── Mesures : grandeurs que cette carte mesure (capteurs). ABSENT = aucune, sauf pour le pseudo-écran historique « sensor » (temp + hum) — toujours lire via measureKindsOf().
  sensors?: MeasureKind[];

  // ── Vote : capacités DÉCLARÉES par le firmware (liste fermée, lib/voteCapability.ts). ABSENT = aucune ; une déclaration seule ne compte jamais dans le quorum.
  caps?: VoteCap[];
}

// ─── ArtistProfile ────────────────────────────────────────────────────────────

export interface ArtistProfile {
  artistId:    string;
  displayName: string;
  /** Identifiant URL unique : /artists/{slug} — normalisé depuis displayName ou saisi manuellement */
  slug?:       string;
  bio?:        string;
  profileImageBlockHash?: string;
  profileImageCrop?: { cx: number; cy: number; zoom: number };
  createdAt:   number;
  updatedAt:   number;
}

// ─── Artistes implicites ──────────────────────────────────────────────────────
// Un ESP appairé (nom choisi à l'appairage) est un artiste, sans attendre qu'un
// ArtistProfile soit créé. Tant que l'ESP n'est lié à aucun profil, il apparaît
// avec l'id synthétique `esp_{deviceId}` ; dès qu'il est lié à un profil
// (device.artistId), il est absorbé par celui-ci. Rien n'est stocké : dérivé à la volée.

export const IMPLICIT_ARTIST_PREFIX = "esp_";

export function implicitArtistId(deviceId: string): string {
  return `${IMPLICIT_ARTIST_PREFIX}${deviceId}`;
}

export function isImplicitArtistDevice(d: Device): boolean {
  return !d.artistId && !!d.artistName?.trim();
}

/** Profil synthétique dérivé d'un ESP appairé sans profil artiste. */
export function implicitArtistProfile(d: Device): ArtistProfile {
  return {
    artistId:    implicitArtistId(d.deviceId),
    displayName: d.artistName!.trim(),
    createdAt:   d.createdAt,
    updatedAt:   d.createdAt,
  };
}

/**
 * Normalise une chaîne en slug URL-safe :
 * minuscules, sans accents, espaces → tirets, caractères non-alphanum supprimés,
 * 3–30 caractères.
 */
export function normalizeSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")   // supprime les accents
    .replace(/[^a-z0-9]+/g, "-")                          // non-alphanum → tiret
    .replace(/^-+|-+$/g, "")                              // trim tirets
    .slice(0, 30);
}

export interface PublicDevice {
  artistName: string;
  screens:    string[];
  isOnline:   boolean;
  lastSeen:   number;
}

export interface OwnedDevice {
  deviceId:   string;
  artistName?: string;
  deviceName?: string;
  timezone?: string;
  measuresPublic?: boolean;
  measuresPublicKinds?: string[];
  artistId?:  string;
  screens:    string[];
  firmware:   string;
  framesSent: number;
  lastPing:   number;
  lastSeen:   number;
  createdAt:  number;
  isOnline:   boolean;
  hasPairCode: boolean;
  publicMode?: boolean;
  acceptsAnaArt?: boolean;
  acceptsConvertedScreens?: string[];
  fixedWorksScreens?: string[];
  lastFrameReceivedAt?: number;
  /** Grandeurs mesurées (capteurs) : permet à l'interface d'afficher « Mesures » sans deviner. */
  sensors?: MeasureKind[];
  /** Dernière mesure reçue (renseignée par GET /api/devices pour les appareils qui mesurent : 1 LINDEX chacun). */
  latest?: { t: number; v: Partial<Record<MeasureKind, number>> } | null;
}

// Unclaimed device (never paired to an artist) — short TTL, this is the
// "opportunistic cleanup" CLAUDE.md refers to: a stray onboarding/test ping
// that nobody ever claimed should fade out on its own.
const TTL_SECONDS = 48 * 60 * 60;
// Paired device (has an artistId/artistName) — a real artist's physical ESP
// that might legitimately sit unplugged for days (power outage, travel,
// moved apartments) shouldn't silently lose its deviceId, mining history and
// pairCode over a weekend. 48h was too aggressive here: it's what turned an
// overnight WiFi hiccup into an orphaned duplicate device with unreachable
// mined blocks — see the incident this constant was raised in response to.
const PAIRED_TTL_SECONDS = 90 * 24 * 60 * 60;
import { ONLINE_MS, ACTIVE_WINDOW_MS } from "@/lib/pullBudget";   // la présence n'est réécrite que toutes les 10 min (quota Redis)

function deviceTtl(device: Device): number {
  return (device.artistId || device.artistName) ? PAIRED_TTL_SECONDS : TTL_SECONDS;
}

function deviceKey(deviceId: string)    { return `device:${deviceId}`; }
function macKey(mac: string)            { return `mac:${mac}`; }
function pairKey(code: string)          { return `pair:${code.toUpperCase()}`; }
function artistKey(artistId: string)    { return `artist:${artistId}`; }
function artistDevKey(deviceId: string) { return `artist:device:${deviceId}`; }
function slugKey(slug: string)          { return `artist:slug:${slug}`; }
function linkCodeKey(code: string)      { return `artist:link:${code.toUpperCase()}`; }
function linkCodeUsedKey(code: string)  { return `artist:link:used:${code.toUpperCase()}`; }

/** Écrans du device qui acceptent les dessins convertis (défaut : tous). */
export function convertedScreensOf(d: Device): string[] {
  const list = d.acceptsConvertedScreens ?? d.screens;
  return list.filter((sc) => d.screens.includes(sc) && sc !== "sensor");   // « sensor » est un pseudo-écran : jamais de conversion
}

function isOnline(d: Device): boolean {
  return Date.now() - d.lastPing < ONLINE_MS;
}

function generateDeviceId(): string {
  return "dev_" + Math.random().toString(36).slice(2, 10).toUpperCase();
}

// Le code d'appairage est une clé d'accès au profil : aléa cryptographique (lib/deviceToken.ts), jamais Math.random (prévisible). Même alphabet, 8 caractères.
function generatePairCode(): string {
  return randomPairCode();
}

export function toPublicDevice(d: Device): PublicDevice {
  return {
    artistName: d.artistName ?? "Artiste inconnu",
    screens:    d.screens,
    isOnline:   isOnline(d),
    lastSeen:   d.lastSeen,
  };
}

export function toOwnedDevice(d: Device): OwnedDevice {
  return {
    deviceId:           d.deviceId,
    artistName:         d.artistName,
    deviceName:         d.deviceName,
    timezone:           d.timezone,
    measuresPublic:     d.measuresPublic !== false,
    measuresPublicKinds: chosenPublicKinds(d),
    artistId:           d.artistId,
    screens:            d.screens,
    firmware:           d.firmware,
    framesSent:         d.framesSent,
    lastPing:           d.lastPing,
    lastSeen:           d.lastSeen,
    createdAt:          d.createdAt,
    isOnline:           isOnline(d),
    hasPairCode:        !!d.pairCode,
    publicMode:         d.publicMode ?? false,
    acceptsAnaArt:      d.acceptsAnaArt ?? false,
    acceptsConvertedScreens: convertedScreensOf(d),
    fixedWorksScreens: fixedWorksScreensOf(d),
    lastFrameReceivedAt: d.lastFrameReceivedAt,
    ...(measureKindsOf(d).length > 0 ? { sensors: measureKindsOf(d) } : {}),
  };
}

// ─── Lecture / écriture ───────────────────────────────────────────────────────

/**
 * Réécrit UNIQUEMENT la clé device:{id} (1 commande) — présence, accusé de réception. saveDevice() en écrit trois (device, mac, pair) : inutile quand
 * la MAC et le code d'appairage n'ont pas changé. Même TTL que saveDevice (48 h non appairé, 90 j appairé).
 */
export async function writeDeviceKey(device: Device): Promise<void> {
  await redis.set(deviceKey(device.deviceId), JSON.stringify(device), { ex: deviceTtl(device) });
}

async function saveDevice(device: Device): Promise<void> {
  // 3 clés : device:id, mac:xxx, pair:CODE — TTL selon deviceTtl() (48h tant
  // que le device n'est associé à personne, 90j une fois appairé)
  const ttl = deviceTtl(device);
  await Promise.all([
    redis.set(deviceKey(device.deviceId), JSON.stringify(device), { ex: ttl }),
    // La MAC est l'identité durable de l'ESP : jamais d'expiration (voir registerDevice)
    redis.set(macKey(device.mac), device.deviceId),
    // Carte appairée : le code est la clé de récupération de son propriétaire (étiquette collée sur la carte, 15/12/2026) → jamais d'expiration.
    // Avant, il expirait après 90 j : la présence (pull, mesures) ne réécrit que device:{id} (writeDeviceKey), donc une carte qui ne redémarrait
    // pas pendant 90 j perdait son code. Retirée par rotatePairCode / releaseDevice / deleteDevice. Aucune commande de plus.
    isOwned(device)
      ? redis.set(pairKey(device.pairCode), device.deviceId)
      : redis.set(pairKey(device.pairCode), device.deviceId, { ex: ttl }),
  ]);
}

export async function getDevice(deviceId: string): Promise<Device | null> {
  const raw = await redis.get<string>(deviceKey(deviceId));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw as Device; } catch { return null; }
}

/** Plusieurs appareils en UNE commande (MGET), alignés sur `ids` (null = absent). */
export async function getDevicesByIds(ids: string[]): Promise<(Device | null)[]> {
  if (ids.length === 0) return [];
  const raws = await redis.mget<unknown[]>(...ids.map(deviceKey));
  return raws.map((raw) => {
    if (!raw) return null;
    try { return typeof raw === "string" ? (JSON.parse(raw) as Device) : (raw as Device); } catch { return null; }
  });
}

export async function getDeviceByMac(mac: string): Promise<Device | null> {
  const deviceId = await redis.get<string>(macKey(mac));
  if (!deviceId) return null;
  return getDevice(deviceId);
}

export async function getDeviceByPairCode(code: string): Promise<Device | null> {
  const deviceId = await redis.get<string>(pairKey(code.toUpperCase()));
  if (!deviceId) return null;
  return getDevice(deviceId);
}

export async function registerDevice(
  mac: string,
  screens: string[],
  firmware: string,
  sceneCapability?: SceneCapability,
  sensors?: MeasureKind[],
  caps?: VoteCap[]
): Promise<{ device: Device; isNew: boolean }> {
  const existing = await getDeviceByMac(mac);
  const knownId  = existing ? null : await redis.get<string>(macKey(mac));

  if (existing) {
    existing.firmware = firmware;
    existing.screens  = screens;
    existing.sceneCapability = sceneCapability;   // absent = firmware sans scene-v1 (efface une déclaration périmée)
    if (caps) existing.caps = caps; else delete existing.caps;   // capacités de vote : déclaration du firmware courant
    if (sensors) existing.sensors = sensors; else delete existing.sensors;   // grandeurs mesurées : déclaration du firmware courant
    existing.lastSeen = Date.now();
    await saveDevice(existing);
    // S'assurer que l'index global contient bien ce device (idempotent) — JAMAIS un capteur : il gonflerait le quorum de validation (getGlobalActiveCount / getPoolSnapshot)
    if (!isSensorScreens(screens) || isValidatorNode({ screens, firmware, caps })) await redis.sadd("devices:all", existing.deviceId);   // un validateur sans écran entre dans l'index électoral (jamais dans une pool d'écran)
    return { device: existing, isNew: false };
  }

  // Fiche expirée mais MAC connue : l'ESP retrouve SON deviceId (et donc ses blocs et son profil)
  // au lieu d'en recevoir un nouveau — le lien inverse artist:device:{id} est permanent.
  const revivedId = knownId ? String(knownId) : null;
  const revivedArtistId = revivedId ? await redis.get<string>(artistDevKey(revivedId)) : null;
  const revivedArtist   = revivedArtistId ? await getArtist(String(revivedArtistId)) : null;

  const device: Device = {
    deviceId:   revivedId ?? generateDeviceId(),
    ...(revivedArtist ? { artistId: revivedArtist.artistId, artistName: revivedArtist.displayName } : {}),
    mac,
    screens,
    firmware,
    ...(sceneCapability ? { sceneCapability } : {}),
    ...(sensors ? { sensors } : {}),
    ...(caps ? { caps } : {}),
    pairCode:   generatePairCode(),
    lastSeen:   Date.now(),
    lastPing:   Date.now(),
    framesSent: 0,
    createdAt:  Date.now(),
  };

  await saveDevice(device);
  if (!isSensorScreens(screens) || isValidatorNode({ screens, firmware, caps })) await redis.sadd("devices:all", device.deviceId);   // jamais un capteur SIMPLE (voir plus haut) ; un validateur déclaré et autorisé, oui
  if (!revivedId) await incrementDeviceCount();
  console.log(`[deviceStore] ${revivedId ? "REVIVED" : "NEW"} ${device.deviceId} (mac: ${mac})`);
  return { device, isNew: !revivedId };
}

export async function pingDevice(deviceId: string): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.lastSeen = Date.now();
  device.lastPing = Date.now();
  await saveDevice(device);
  return device;
}

export async function setArtistName(deviceId: string, artistName: string): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.artistName = artistName;
  await saveDevice(device);
  return device;
}

export async function rotatePairCode(deviceId: string): Promise<string | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  // Supprime l'ancienne clé pair
  await redis.del(pairKey(device.pairCode));
  device.pairCode = generatePairCode();
  await saveDevice(device);
  return device.pairCode;
}

export async function incrementFramesSent(deviceId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device) return;
  device.framesSent += 1;
  // Pas de saveDevice complet ici — on fait un simple incr pour éviter 3 writes
  // On met juste à jour le champ dans le device stocké
  await redis.set(deviceKey(deviceId), JSON.stringify({ ...device }), { ex: deviceTtl(device) });
}

export async function getAllDevices(): Promise<Device[]> {
  // Chemin normal : index explicite devices:all (maintenu à l'enregistrement et à la suppression) →
  // 2 commandes (SMEMBERS + MGET), quel que soit le nombre de clés Redis. Les ids dont la fiche a expiré
  // sont retirés de l'index au passage. Repli SCAN seulement si l'index est vide (base jamais indexée).
  const ids = (await redis.smembers("devices:all")) as string[];
  if (ids.length > 0) {
    const vals = await redis.mget<(string | Device | null)[]>(...ids.map((id) => deviceKey(id)));
    const out: Device[] = [];
    const stale: string[] = [];
    vals.forEach((v, i) => {
      if (!v) { stale.push(ids[i]); return; }
      try { out.push(typeof v === "string" ? JSON.parse(v) : v); } catch { stale.push(ids[i]); }
    });
    if (stale.length > 0) redis.srem("devices:all", ...stale).catch(() => {});
    return out;
  }
  let cursor = 0;
  const keys: string[] = [];
  do {
    const [next, batch] = await redis.scan(cursor, { match: "device:*", count: 100 });
    cursor = Number(next);
    keys.push(...(batch as string[]));
  } while (cursor !== 0);

  if (keys.length === 0) return [];
  const values = await redis.mget<(string | null)[]>(...keys);
  return values
    .filter((v): v is string => !!v)
    .map((v) => { try { return typeof v === "string" ? JSON.parse(v) : v; } catch { return null; } })
    .filter((v): v is Device => v !== null);
}

export async function deleteDevice(deviceId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device) return;
  await Promise.all([
    redis.del(deviceKey(deviceId)),
    redis.del(macKey(device.mac)),
    redis.del(pairKey(device.pairCode)),
    redis.srem("devices:all", deviceId),
  ]);
  await decrementDeviceCount();
}

/**
 * Compte les devices actifs sur l'ensemble du réseau (tous écrans confondus).
 * Un device est "actif" si son lastPing est récent (< ACTIVE_WINDOW_MS).
 * Utilisé pour le quorum global de validation Proof-of-Draw.
 */
export async function getGlobalPoolInfo(activeWindowMs = ACTIVE_WINDOW_MS): Promise<{ count: number; summary: PoolSummary }> {
  const allIds = (await redis.smembers("devices:all")) as string[];
  const now = Date.now();
  if (!allIds || allIds.length === 0) return summarizePool([], now, activeWindowMs);   // plancher de 1 : jamais de division par zéro
  const values = await redis.mget<(string | null)[]>(...allIds.map(deviceKey));

  // Nettoyer les IDs expirés en fire-and-forget
  const expired = allIds.filter((_, i) => !values[i]);
  if (expired.length > 0) {
    Promise.all(expired.map((id) => redis.srem("devices:all", id))).catch(() => {});
  }

  const devices = values.map((raw) => {
    if (!raw) return null;
    try { return (typeof raw === "string" ? JSON.parse(raw) : raw) as Device; } catch { return null; }
  });
  // Règle de décompte nommée et testée dans lib/electorate.ts (appairé, actif, pas un capteur seul, firmware capable de voter en v2, pas trop de manques consécutifs).
  // Minimum 1 : si aucun device n'est compté, on autorise 1 vote pour éviter un blocage total — le résumé le dit (`floor`) : ce « 1 » n'est alors PAS un validateur.
  return summarizePool(devices, now, activeWindowMs);
}

export async function getGlobalActiveCount(activeWindowMs = ACTIVE_WINDOW_MS): Promise<number> {
  return (await getGlobalPoolInfo(activeWindowMs)).count;
}

/**
 * Instantané de TOUS les appareils lus pour le plan d'éligibilité (Lot 2, ELIGIBILITY_MODE shadow/enforce). Même coût que getGlobalActiveCount (1 SMEMBERS + 1 MGET) : à appeler À SA PLACE,
 * jamais en plus. `legacyCount` = exactement ce que renvoie getGlobalActiveCount (appairés ET actifs, minimum 1) : le quorum historique reste calculable pour comparaison.
 */
export async function getPoolSnapshot(activeWindowMs = ACTIVE_WINDOW_MS): Promise<{ devices: Device[]; legacyCount: number; summary: PoolSummary }> {
  const allIds = (await redis.smembers("devices:all")) as string[];
  if (!allIds || allIds.length === 0) return { devices: [], legacyCount: 1, summary: summarizePool([], Date.now(), activeWindowMs).summary };
  const now = Date.now();
  const values = await redis.mget<(string | null)[]>(...allIds.map(deviceKey));
  const expired = allIds.filter((_, i) => !values[i]);
  if (expired.length > 0) Promise.all(expired.map((id) => redis.srem("devices:all", id))).catch(() => {});
  const devices: Device[] = [];
  const all: (Device | null)[] = [];
  for (const raw of values) {
    if (!raw) continue;
    try { const d = typeof raw === "string" ? JSON.parse(raw) : (raw as Device); all.push(d); if ((!isSensorScreens(d.screens) || isValidatorNode(d)) && participatesInVoteNetwork(d) && isResponsiveVoter(d)) devices.push(d); } catch { /* entrée illisible : ignorée */ }   // un capteur seul n'est jamais un validateur
  }
  const legacy = devices.filter((d) => !!(d.artistId || d.artistName) && now - d.lastPing < activeWindowMs).length;
  return { devices, legacyCount: Math.max(1, legacy), summary: summarizePool(all, now, activeWindowMs).summary };
}

// ─── Axe 2 : ESP en prêt public ──────────────────────────────────────────────

/**
 * Active ou désactive le mode prêt public (toggle manuel).
 */
export async function setPublicMode(deviceId: string, enabled: boolean): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.publicMode = enabled;
  await saveDevice(device);
  return device;
}

/**
 * Retourne tous les devices en mode public et online.
 * Un device est "disponible" si publicMode=true.
 */
export async function getPublicDevices(): Promise<Device[]> {
  const all = await getAllDevices();
  return all.filter((d) => d.publicMode === true);
}

// ─── Pont ANA : réception d'œuvres modérées ──────────────────────────────────

/**
 * Active ou désactive la réception d'œuvres ANA (toggle manuel, indépendant
 * de publicMode).
 */
export async function setAcceptsAnaArt(deviceId: string, enabled: boolean): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.acceptsAnaArt = enabled;
  await saveDevice(device);
  return device;
}

/**
 * Retourne tous les devices ayant activé la réception d'œuvres ANA, filtrés
 * par écran s'il est fourni.
 */
export async function getAnaArtDevices(screen?: string): Promise<Device[]> {
  const all = await getAllDevices();
  return all.filter((d) => d.acceptsAnaArt === true && (!screen || d.screens.includes(screen)));
}

// ─── Conversion inter-écrans ─────────────────────────────────────────────────

/** Active/désactive, pour UN écran d'un device, la réception de dessins convertis depuis d'autres types d'écran. */
export async function setAcceptsConvertedScreen(
  deviceId: string, screen: string, enabled: boolean,
): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device || !device.screens.includes(screen)) return null;
  const set = new Set(convertedScreensOf(device));
  if (enabled) set.add(screen); else set.delete(screen);
  device.acceptsConvertedScreens = [...set];
  await saveDevice(device);
  return device;
}

/** Active/désactive, pour UN écran d'un device, l'affichage des œuvres fixes (lib/fixedWorks.ts). */
export async function setShowsFixedWorks(deviceId: string, screen: string, enabled: boolean): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device || !device.screens.includes(screen) || screen === "sensor") return null;
  const set = new Set(fixedWorksScreensOf(device));
  if (enabled) set.add(screen); else set.delete(screen);
  device.fixedWorksScreens = [...set];
  await saveDevice(device);
  return device;
}

/** Devices dont l'écran `screen` a opté pour la réception de dessins convertis ET qui affichent des œuvres fixes sur cet écran (un écran dynamique en « animations seulement » n'en reçoit pas). */
export async function getConvertedReceivers(screen: string): Promise<Device[]> {
  const all = await getAllDevices();
  return all.filter((d) => convertedScreensOf(d).includes(screen) && fixedWorksScreensOf(d).includes(screen));
}

/**
 * Met à jour lastFrameReceivedAt lors d'un ack-frame.
 * Désactive publicMode si l'artiste a repris son ESP (il reçoit à nouveau des frames).
 */
export async function ackFrameReceived(deviceId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device) return;
  device.lastFrameReceivedAt = Date.now();
  await saveDevice(device);
}

// ─── Profils artistes ─────────────────────────────────────────────────────────

export async function getArtist(artistId: string): Promise<ArtistProfile | null> {
  const raw = await redis.get(artistKey(artistId));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw as ArtistProfile; } catch { return null; }
}

/**
 * Cherche le profil artiste associé à un device.
 * Utilise la clé inverse `artist:device:{deviceId}` pour éviter un scan.
 */
export async function getArtistByDevice(deviceId: string): Promise<ArtistProfile | null> {
  const rawId = await redis.get(artistDevKey(deviceId));
  if (!rawId) return null;
  const artistId = typeof rawId === "string" ? rawId : String(rawId);
  return getArtist(artistId);
}

/**
 * Cherche un profil artiste par son slug URL.
 * Retourne null si slug inconnu.
 */
export async function getArtistBySlug(slug: string): Promise<ArtistProfile | null> {
  const artistId = await redis.get<string>(slugKey(slug));
  if (!artistId) return null;
  return getArtist(typeof artistId === "string" ? artistId : String(artistId));
}

/**
 * Vérifie si un slug est disponible.
 * Retourne true si libre ou si le slug appartient déjà à currentArtistId.
 */
export async function isSlugAvailable(slug: string, currentArtistId?: string): Promise<boolean> {
  const existing = await redis.get<string>(slugKey(slug));
  if (!existing) return true;
  const id = typeof existing === "string" ? existing : String(existing);
  return id === currentArtistId;
}

/**
 * Retourne tous les deviceIds liés à un artistId (via scan des devices).
 * Utilisé lors de la fusion de sessions cross-device.
 */
export async function getDeviceIdsByArtist(artistId: string): Promise<string[]> {
  // On scanne les clés artist:device:* — plus rapide qu'un getAllDevices()
  let cursor = 0;
  const ids: string[] = [];
  do {
    const [next, batch] = await redis.scan(cursor, { match: "artist:device:*", count: 100 });
    cursor = Number(next);
    for (const key of batch as string[]) {
      const val = await redis.get<string>(key);
      const aid = val ? (typeof val === "string" ? val : String(val)) : null;
      if (aid === artistId) {
        // Extrait le deviceId depuis la clé "artist:device:{deviceId}"
        ids.push((key as string).replace("artist:device:", ""));
      }
    }
  } while (cursor !== 0);
  return ids;
}

/**
 * Crée ou met à jour un profil artiste.
 * Si slug fourni : valide unicité + gère l'index artist:slug:{slug}.
 * Si pas de slug sur un nouveau profil : auto-génère depuis displayName.
 */
export async function createOrUpdateArtist(
  displayName: string,
  bio?: string,
  existingArtistId?: string,
  profileImageBlockHash?: string,
  profileImageCrop?: { cx: number; cy: number; zoom: number },
  slug?: string,
): Promise<ArtistProfile> {
  const artistId = existingArtistId ?? crypto.randomUUID();
  const existing = existingArtistId ? await getArtist(existingArtistId) : null;

  // Résolution du slug :
  // 1. Si fourni explicitement → valider + utiliser
  // 2. Si profil existant avait déjà un slug → conserver
  // 3. Nouveau profil sans slug → auto-générer depuis displayName
  let resolvedSlug = slug ?? existing?.slug;
  if (!resolvedSlug) {
    resolvedSlug = normalizeSlug(displayName);
    // En cas de collision sur un nouveau profil, ajouter un suffixe numérique
    if (resolvedSlug.length < 3) resolvedSlug = `artist-${artistId.slice(0, 6)}`;
    let candidate = resolvedSlug;
    let suffix = 2;
    while (!(await isSlugAvailable(candidate, artistId))) {
      candidate = `${resolvedSlug}-${suffix++}`;
    }
    resolvedSlug = candidate;
  }

  const profile: ArtistProfile = {
    artistId,
    displayName: displayName.trim().slice(0, 60),
    slug:        resolvedSlug,
    bio:         bio?.trim().slice(0, 300),
    profileImageBlockHash: profileImageBlockHash ?? existing?.profileImageBlockHash,
    profileImageCrop:      profileImageCrop ?? existing?.profileImageCrop,
    createdAt:   existing?.createdAt ?? Date.now(),
    updatedAt:   Date.now(),
  };

  // Si le slug a changé, supprimer l'ancien index
  if (existing?.slug && existing.slug !== resolvedSlug) {
    await redis.del(slugKey(existing.slug));
  }

  await Promise.all([
    // Profils permanents : aucune expiration (quelques octets par artiste)
    redis.set(artistKey(artistId), JSON.stringify(profile)),
    redis.set(slugKey(resolvedSlug), artistId),
    redis.sadd("artists:all", artistId),
  ]);
  return profile;
}

/**
 * Supprime complètement un profil artiste de la base.
 * - Retire le profil, le slug, la membership dans artists:all.
 * - Déliaison de tous les devices (supprime artist:device:{id}, efface device.artistId).
 * - Les blocs de la blockchain restent intacts (attributions au moment du minage).
 */
export async function deleteArtist(artistId: string): Promise<void> {
  const profile = await getArtist(artistId);
  if (!profile) return;

  // Trouver tous les devices liés à cet artiste
  const deviceIds = await getDeviceIdsByArtist(artistId);

  await Promise.all([
    redis.del(artistKey(artistId)),
    redis.srem("artists:all", artistId),
    ...(profile.slug ? [redis.del(slugKey(profile.slug))] : []),
    ...deviceIds.map(async (deviceId) => {
      // Supprimer la clé inverse
      await redis.del(artistDevKey(deviceId));
      // Effacer artistId sur le device lui-même
      const device = await getDevice(deviceId);
      if (device) {
        device.artistId = undefined;
        device.artistName = undefined;
        await saveDevice(device);
      }
    }),
  ]);
}

// ─── Codes de liaison cross-device ───────────────────────────────────────────

const LINK_CODE_TTL = 600; // 10 minutes
interface LinkCodePayload {
  artistId:  string;
  createdAt: number;
}

/**
 * Génère un code de liaison (10 min) permettant à un autre navigateur
 * de rejoindre le même profil artiste.
 */
export async function createLinkCode(artistId: string): Promise<{ code: string; expiresAt: number }> {
  const code = generateLinkCode();   // aléa cryptographique (lib/linkCode.ts)
  const payload: LinkCodePayload = { artistId, createdAt: Date.now() };
  await redis.set(linkCodeKey(code), JSON.stringify(payload), { ex: LINK_CODE_TTL });
  return { code, expiresAt: Date.now() + LINK_CODE_TTL * 1000 };
}

/**
 * Valide un code de liaison et retourne l'artistId associé. USAGE UNIQUE ATOMIQUE : GETDEL — deux navigateurs qui
 * saisissent le même code au même instant ne peuvent pas l'obtenir tous les deux. Laisse une trace « utilisé » (10 min)
 * pour que l'appareil qui a généré le code sache que l'appairage a eu lieu.
 */
export async function consumeLinkCode(code: string): Promise<string | null> {
  const raw = await redis.getdel<string>(linkCodeKey(code));
  if (!raw) return null;
  try {
    const payload: LinkCodePayload = typeof raw === "string" ? JSON.parse(raw) : raw;
    await redis.set(linkCodeUsedKey(code), "1", { ex: LINK_CODE_TTL });
    return payload.artistId;
  } catch {
    return null;
  }
}

/** État d'un code (pour l'appareil qui l'a généré) : en attente, utilisé, ou expiré — sans jamais le consommer. */
export async function peekLinkCode(code: string): Promise<LinkCodeStatus> {
  if (await redis.get(linkCodeKey(code))) return "pending";
  return (await redis.get(linkCodeUsedKey(code))) ? "used" : "expired";
}

/** Le device est-il rattaché à ce profil ? (1 GET sur la clé inverse — utilisé pour les droits d'un navigateur appairé.) */
export async function isDeviceLinkedToArtist(deviceId: string, artistId: string): Promise<boolean> {
  return (await redis.get<string>(artistDevKey(deviceId))) === artistId;
}

/**
 * Lie un device à un profil artiste (stocke le lien dans la clé inverse
 * et met à jour le champ artistId sur le device).
 */
export async function linkDeviceToArtist(deviceId: string, artistId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device) return;
  device.artistId = artistId;
  await Promise.all([
    saveDevice(device),
    redis.set(artistDevKey(deviceId), artistId),
  ]);
}

/**
 * Détache un device de son profil artiste (il redevient un artiste "implicite"
 * sous son nom actuel). Supprime la clé inverse ET device.artistId ensemble.
 * Les blocs déjà minés sous cet id restent attribués à l'appareil, pas au profil.
 */
export async function unlinkDeviceFromArtist(deviceId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device) return;
  device.artistId = undefined;
  await Promise.all([saveDevice(device), redis.del(artistDevKey(deviceId))]);
}

/**
 * Libère un ESP (don / remise à zéro) : il quitte le profil, perd noms et réglages de partage,
 * et reçoit un NOUVEAU code d'appairage (l'ancien cesse de fonctionner). Son deviceId (donc sa MAC)
 * ne change pas : le nouveau propriétaire l'onboarde comme un ESP neuf. Retourne le nouveau code.
 */
export async function releaseDevice(deviceId: string): Promise<string | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  await Promise.all([redis.del(artistDevKey(deviceId)), redis.del(pairKey(device.pairCode))]);
  device.artistId = undefined;
  device.artistName = undefined;
  device.deviceName = undefined;
  device.publicMode = false;
  device.acceptsAnaArt = false;
  device.pairCode = generatePairCode();
  await saveDevice(device);
  return device.pairCode;
}

/**
 * Met à jour la clé publique ED25519 d'un device (envoyée à chaque register).
 * No-op si la clé est identique à celle déjà stockée.
 */
export async function updateDevicePublicKey(deviceId: string, publicKey: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!device || device.publicKey === publicKey) return;
  device.publicKey = publicKey;
  await saveDevice(device);
}

/**
 * Efface la clé publique d'un appareil (réinitialisation par le PROPRIÉTAIRE, route reset-key) : le prochain /api/register en enregistrera une nouvelle, même avec PIN_DEVICE_KEY=true.
 * Retourne null si l'appareil n'existe pas. 1 lecture + 1 écriture, uniquement sur action du propriétaire.
 */
export async function resetDeviceKey(deviceId: string): Promise<{ hadKey: boolean } | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  const hadKey = !!device.publicKey;
  if (hadKey) { delete device.publicKey; await writeDeviceKey(device); }   // UNE commande (clé device:{id} seule) : la MAC et le code d'appairage n'ont pas changé
  return { hadKey };
}

/**
 * Renomme un appareil (deviceName distinct de artistName).
 */
/** Rend les mesures de l'appareil publiques (vue réseau + historique /api/sensor?public=1) ou privées. Réglage du propriétaire ; défaut : publiques. */
export async function setMeasuresPublic(deviceId: string, enabled: boolean): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.measuresPublic = enabled;
  await saveDevice(device);
  return device;
}

/** Choisit les grandeurs PUBLIQUES de l'appareil (liste blanche nettoyée par l'appelant : lib/measurePrivacy.sanitizePublicKinds). Réglage du propriétaire. */
export async function setMeasuresPublicKinds(deviceId: string, kinds: string[]): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.measuresPublicKinds = kinds;
  await saveDevice(device);
  return device;
}

/** Fuseau horaire de l'appareil (validé par l'appelant : lib/deviceTime.isValidTimezone). */
export async function setDeviceTimezone(deviceId: string, timezone: string): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.timezone = timezone;
  await saveDevice(device);
  return device;
}

export async function setDeviceName(deviceId: string, deviceName: string): Promise<Device | null> {
  const device = await getDevice(deviceId);
  if (!device) return null;
  device.deviceName = deviceName.trim().slice(0, 40);
  await saveDevice(device);
  return device;
}
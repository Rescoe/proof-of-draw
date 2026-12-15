// tests/deviceAccessHardening.test.ts — durcissement de l'accès aux appareils (15/12/2026).
// Failles corrigées : (1) /api/register rendait le code d'appairage à quiconque envoyait la MAC d'une carte (la MAC circule en clair dans le Wi-Fi) :
// code ⇒ profil du propriétaire via /api/onboard ; (2) /api/onboard ouvrait le profil d'une carte APPAIRÉE à partir de sa seule MAC ;
// (3) code d'appairage tiré par Math.random ; (4) la clé pair:{code} d'une carte appairée expirait après 90 j sans redémarrage (étiquette de récupération inutilisable).
// Prouvé ici : logique pure du jeton (format, déterminisme, séparation) + garde-fous STATIQUES des routes. NON prouvé : comportement sur carte (aucun firmware modifié).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PAIR_ALPHABET, acceptsDeviceCredential, deviceToken, isOwned, randomPairCode, registerPairCodeField } from "../lib/deviceToken";

const root = path.join(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
const SECRET = "secret-de-test-0123456789";
const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;   // contrat des firmwares R4 (regPairCodeOk) : 8 caractères exactement, cet alphabet
const DEV = { deviceId: "dev_T46HBXG1", pairCode: "ABCD2345" };

test("alphabet : 32 symboles distincts, identique à celui que vérifient les firmwares R4", () => {
  assert.equal(PAIR_ALPHABET.length, 32);
  assert.equal(new Set(PAIR_ALPHABET).size, 32);
  assert.match(read("arduino_uno_r4/pod_uno_r4_eink29/pod_uno_r4_eink29.ino"), new RegExp(`"${PAIR_ALPHABET}"`));
});

test("code d'appairage : aléa cryptographique, format du contrat, plus de Math.random pour le code", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) { const c = randomPairCode(); assert.match(c, CODE_RE); seen.add(c); }
  assert.ok(seen.size > 1990, "pas de répétition anormale");
  const store = read("lib/deviceStore.ts");
  // L'identifiant d'appareil (public) peut garder Math.random ; le CODE (clé d'accès au profil) non.
  assert.match(store, /function generatePairCode\(\): string \{\s*return randomPairCode\(\);\s*\}/);
  const tok = read("lib/deviceToken.ts"), i = tok.indexOf("export function randomPairCode(");
  const body = tok.slice(i, tok.indexOf("\n}", i));
  assert.match(body, /crypto\.getRandomValues\(/);
  assert.doesNotMatch(body, /Math\.random/);
});

test("jeton machine : format du contrat, déterministe, différent du code, dépend du secret, de l'appareil et du code", async () => {
  const t = await deviceToken(DEV.deviceId, DEV.pairCode, SECRET);
  assert.match(t, CODE_RE);
  assert.equal(await deviceToken(DEV.deviceId, DEV.pairCode, SECRET), t);
  assert.notEqual(t, DEV.pairCode);
  assert.notEqual(await deviceToken(DEV.deviceId, DEV.pairCode, "autre-secret"), t);
  assert.notEqual(await deviceToken("dev_AAAAAAAA", DEV.pairCode, SECRET), t);
  assert.notEqual(await deviceToken(DEV.deviceId, "ZZZZ9999", SECRET), t, "régénérer le code change le jeton");
});

test("register : carte appairée ⇒ jeton ; carte libre ⇒ vrai code (affiché en QR)", async () => {
  const tok = await deviceToken(DEV.deviceId, DEV.pairCode, SECRET);
  assert.equal(await registerPairCodeField({ ...DEV }, SECRET), DEV.pairCode);
  assert.equal(await registerPairCodeField({ ...DEV, artistName: "Cousin" }, SECRET), tok);
  assert.equal(await registerPairCodeField({ ...DEV, artistId: "be4e0a80-d6bf-40e0" }, SECRET), tok);
  assert.equal(isOwned({}), false);
  assert.equal(isOwned({ artistName: "x" }), true);
});

test("sensor : accepte le vrai code et le jeton, refuse tout le reste", async () => {
  const d = { ...DEV, artistName: "Cousin" };
  const tok = await deviceToken(d.deviceId, d.pairCode, SECRET);
  assert.equal(await acceptsDeviceCredential(d, d.pairCode, SECRET), true);
  assert.equal(await acceptsDeviceCredential(d, tok, SECRET), true);
  assert.equal(await acceptsDeviceCredential(d, await deviceToken(d.deviceId, d.pairCode, "autre-secret"), SECRET), false);
  assert.equal(await acceptsDeviceCredential(d, "ABCD2346", SECRET), false);
  assert.equal(await acceptsDeviceCredential(d, "", SECRET), false);
  assert.equal(await acceptsDeviceCredential(d, "A".repeat(200), SECRET), false);
  assert.equal(await acceptsDeviceCredential({ ...d, pairCode: "" }, "", SECRET), false);
});

test("route /api/register : ne renvoie jamais device.pairCode brut", () => {
  const r = read("app/api/register/route.ts");
  assert.doesNotMatch(r, /pairCode:\s*device\.pairCode/);
  assert.match(r, /pairCode:\s*await registerPairCodeField\(device, sessionSecret\(\)\)/);
});

test("route /api/sensor : la vérification passe par acceptsDeviceCredential (plus de comparaison directe)", () => {
  const r = read("app/api/sensor/route.ts");
  assert.doesNotMatch(r, /device\.pairCode !== pairCode/);
  assert.match(r, /acceptsDeviceCredential\(device, pairCode, sessionSecret\(\)\)/);
});

test("route /api/onboard : la MAC seule n'ouvre jamais une carte appairée, et le refus précède toute écriture de session", () => {
  const r = read("app/api/onboard/route.ts");
  const iMac = r.indexOf("getDeviceByMac("), iRefuse = r.indexOf("if (isOwned(device))"), iSession = r.indexOf("await setSession(");
  assert.ok(iMac > 0 && iMac < iRefuse && iRefuse < iSession, "ordre : lecture par MAC, refus si appairée, puis session");
  assert.match(r.slice(iRefuse, iRefuse + 300), /status: 403/);
});

test("deviceStore : la clé pair: d'une carte appairée n'expire plus ; celle d'une carte libre garde son TTL", () => {
  const s = read("lib/deviceStore.ts");
  assert.match(s, /isOwned\(device\)\s*\?\s*redis\.set\(pairKey\(device\.pairCode\), device\.deviceId\)\s*:\s*redis\.set\(pairKey\(device\.pairCode\), device\.deviceId, \{ ex: ttl \}\)/);
  for (const fn of ["rotatePairCode", "releaseDevice", "deleteDevice"]) {
    const i = s.indexOf(`export async function ${fn}(`);
    assert.ok(i > 0, fn);
    assert.match(s.slice(i, i + 700), /redis\.del\(pairKey\(device\.pairCode\)\)/, `${fn} retire l'ancienne clé pair:`);
  }
});

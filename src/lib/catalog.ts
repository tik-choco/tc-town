// Public character catalog — publish a character (public or unlisted),
// browse/consume what others have published, and share a direct link to a
// single unlisted character. Built on the same signed-wire + storage_add/CID
// + wire-log-replay pattern proven by tc-chat's post stream (see
// usePostStream.ts/useHistorySync.ts/chatStore.ts) and tc-town's own
// crypto/didIdentity.ts + lib/wireSign.ts.
//
// Everything here is lazy: importing this module never touches the mist
// node. Only connectCatalog(), publishCharacter(), fetchCatalogPayload() and
// importCatalogEntry() do — the last two because storage_get/storage_add
// need the mistlib wasm runtime initialized (via getNode()) regardless of
// whether the catalog *room* has been joined, e.g. resolving a share link
// without ever browsing the public catalog.
import {
  getNode,
  subscribeEvent,
  isRawEvent,
  decodeRawPayload,
  localNodeId,
  storage_add,
  storage_get,
  DELIVERY_RELIABLE,
} from "./mistClient";
import { signWireFields, verifyWire } from "./wireSign";
import { ensureDidIdentity } from "../crypto/didIdentity";
import { buildCharacterExportFile, importExportedCharacters, importWorldSettings } from "./exportImport";
import { getCharacter, saveCharacter, subscribeCharacters } from "./characterStorage";
import { isVaultRefresh } from './vault/changeTracker';
import { getVrmBytesForAvatar, importVrmFile } from "../vrm/library";
import { evaluateVrmRedistribution } from "../vrm/redistribution";
import {
  CATALOG_ROOM_ID,
  coerceCatalogPayload,
  type CatalogEntryWire,
  type CatalogHistoryRequestWire,
  type CatalogPayloadV1,
  type CatalogRemoveWire,
  type PublishState,
  type PublishVisibility,
} from "./catalogTypes";
import {
  appendCatalogWireLog,
  getCatalogEntry,
  getCatalogProfile,
  getLastAnnouncement,
  getNewestRemovalTime,
  getPublishState,
  isOutdatedCatalogWire,
  listPublished,
  loadCatalogWireLog,
  removeCatalogEntry,
  removePublishState,
  upsertCatalogEntry,
  upsertPublishState,
} from "./catalogStore";

// Read-only stores + types are re-exported here so lib/catalog.ts is the one
// module Worker C's UI needs to import from.
export {
  getPublishState,
  listPublished,
  subscribePublished,
  listCatalogEntries,
  subscribeCatalogDirectory,
  getCatalogProfile,
  setCatalogProfile,
  subscribeCatalogProfile,
} from "./catalogStore";
export type {
  CatalogEntry,
  CatalogEntryWire,
  CatalogPayloadV1,
  CatalogProfile,
  CatalogRemoveWire,
  PublishState,
  PublishVisibility,
} from "./catalogTypes";

const HISTORY_REQUEST_DELAY_MS = 700;
const ANSWER_THROTTLE_MS = 3000;
const REPUBLISH_DEBOUNCE_MS = 2000;
const CONNECT_TIMEOUT_MS = 15_000;
const checkedVrmCids = new Set<string>();
/** How often each character's visibility changed (including to not shared), so a slower publish can notice it. */
const sharingChangeCounts = new Map<string, number>();

/** Makes publishes of this character that are still in flight stop. Returns the new count. */
function countSharingChange(characterId: string): number {
  const count = (sharingChangeCounts.get(characterId) ?? 0) + 1;
  sharingChangeCounts.set(characterId, count);
  return count;
}

// --- publishing -----------------------------------------------------------------

function isWellFormedEntryWire(wire: CatalogEntryWire): boolean {
  return (
    typeof wire.entryId === "string" &&
    wire.entryId !== "" &&
    typeof wire.name === "string" &&
    typeof wire.summary === "string" &&
    typeof wire.hasVrm === "boolean" &&
    typeof wire.cid === "string" &&
    wire.cid !== "" &&
    typeof wire.fromId === "string" &&
    wire.fromId !== "" &&
    typeof wire.fromName === "string" &&
    typeof wire.publishedAt === "number" &&
    typeof wire.updatedAt === "number" &&
    (wire.vrmCid === undefined || typeof wire.vrmCid === "string")
  );
}

/**
 * Exports the character using lib/exportImport.ts, uploads eligible VRM bytes
 * and the catalog payload to mist storage, and upserts local PublishState.
 * When `visibility` is "public" this also
 * joins the catalog room and broadcasts a signed CatalogEntryWire; an
 * "unlisted" publish is discoverable via shareLinkForCid. Making a listed
 * character "unlisted" also withdraws it from the catalog; if that fails, the
 * call rejects and the character stays recorded as public, so it can be retried.
 */
export async function publishCharacter(
  characterId: string,
  visibility: PublishVisibility,
): Promise<PublishState> {
  const character = getCharacter(characterId);
  if (!character) throw new Error(`catalog: character not found: ${characterId}`);
  let sharingChanges = sharingChangeCounts.get(characterId);
  function checkStillWanted() {
    if (sharingChangeCounts.get(characterId) !== sharingChanges || !getCharacter(characterId)) {
      throw new Error("catalog: sharing was stopped or changed while publishing");
    }
  }
  // Fail before anything is recorded or uploaded if the DID can't be read.
  if (visibility === "public" || getPublishState(characterId)?.visibility === "public") await ensureDidIdentity();

  const file = await buildCharacterExportFile(character);
  let exportedCharacter = file.characters[0];
  const world = file.worlds?.[0] ?? null;

  let vrmCid: string | undefined;
  let vrmWithheld: true | undefined;
  if (character.avatar?.kind === "vrm") {
    const bytes = await getVrmBytesForAvatar(character.avatar.blobKey, character.avatar.checksum)
      .catch(() => undefined);
    if (bytes && evaluateVrmRedistribution(bytes).allowed) {
      vrmCid = await storage_add(character.avatar.fileName || "avatar.vrm", bytes);
      checkedVrmCids.add(vrmCid);
    } else {
      vrmWithheld = true;
      exportedCharacter = { ...exportedCharacter, avatar: null };
    }
  }

  const payload: CatalogPayloadV1 = {
    app: "tc-town",
    kind: "catalog-character",
    version: 1,
    character: exportedCharacter,
    world,
    ...(vrmCid ? { vrmCid } : {}),
    ...(vrmWithheld ? { vrmWithheld } : {}),
  };

  const cid = await storage_add(
    `catalog-${characterId}.json`,
    new TextEncoder().encode(JSON.stringify(payload)),
  );

  let sendRemoval = visibility === "unlisted" ? await prepareRemoval(characterId) : null;
  const ownDid = visibility === "public" ? (await ensureDidIdentity()).did : null;

  // No awaits from here until the state is recorded, as in unpublishCharacter.
  checkStillWanted();
  while (sendRemoval && !sendRemoval()) {
    sendRemoval = await prepareRemoval(characterId);
    checkStillWanted();
  }
  // Peers may ignore entries that aren't newer than our removals, including those of
  // other entries, so stay ahead of them even if this device's clock was set back.
  const lastTime = ownDid
    ? Math.max(getLastAnnouncement(characterId, ownDid)?.time ?? 0, getNewestRemovalTime(ownDid))
    : 0;
  const now = Math.max(Date.now(), lastTime + 1);
  const existing = getPublishState(characterId);
  const nextState: PublishState = {
    characterId,
    visibility,
    cid,
    vrmCid,
    ...(vrmWithheld ? { vrmWithheld: true } : {}),
    publishedAt: existing?.publishedAt ?? Date.now(),
    updatedAt: now,
  };
  upsertPublishState(nextState);
  if (sendRemoval && getPublishState(characterId)?.visibility !== "unlisted") {
    throw new Error("The sharing record could not be updated");
  }
  if (existing?.visibility !== visibility) sharingChanges = countSharingChange(characterId);
  markRepublishBaseline(characterId, character.updatedAt);

  if (visibility === "public") {
    await connectCatalogWithTimeout();
    const identity = await ensureDidIdentity();
    const profile = getCatalogProfile();
    const unsigned = {
      type: "tc-town:catalog-entry" as const,
      entryId: characterId,
      name: character.sheet.name || "",
      summary: character.sheet.summary || "",
      hasVrm: vrmCid !== undefined,
      cid,
      fromId: identity.did,
      fromName: profile.displayName,
      publishedAt: nextState.publishedAt,
      updatedAt: nextState.updatedAt,
    };
    const wire: CatalogEntryWire = { ...unsigned, signature: await signWireFields(unsigned) };
    const node = await getNode();
    checkStillWanted();
    if (isOutdatedCatalogWire(wire)) return nextState; // a newer publish was faster
    node.sendMessage(null, wire, DELIVERY_RELIABLE, CATALOG_ROOM_ID);
    appendCatalogWireLog(wire);
    // Own broadcasts aren't echoed back by mist, so reflect it into the local
    // directory view directly (same optimistic-update approach as tc-chat's
    // usePostStream) — the catalog listing should include my own public
    // characters without a network round trip.
    upsertCatalogEntry({
      entryId: wire.entryId,
      name: wire.name,
      summary: wire.summary,
      hasVrm: wire.hasVrm,
      cid: wire.cid,
      fromId: wire.fromId,
      fromName: wire.fromName,
      publishedAt: wire.publishedAt,
      updatedAt: wire.updatedAt,
      receivedAt: Date.now(),
    });
  }

  return nextState;
}

/** Joins the catalog room, giving up on an attempt that never settles so the caller can retry. */
async function connectCatalogWithTimeout(): Promise<void> {
  const connecting = connectCatalog();
  const generation = connectionGeneration;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Catalog connection timed out"));
          // Drop the stuck attempt, unless someone already started a new one.
          if (generation === connectionGeneration) disconnectCatalog();
        }, CONNECT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Signs a removal and joins the catalog room if the character has a public
 * entry of ours, and returns a function that sends it. That function sends
 * nothing and returns false if a publish finished after the signing, because
 * peers would ignore the older removal; prepare a new one then. Returns null if
 * there is nothing to withdraw.
 */
async function prepareRemoval(characterId: string): Promise<(() => boolean) | null> {
  const isPublic = getPublishState(characterId)?.visibility === "public";
  // Older versions sent no removal when switching to "unlisted", so an unlisted
  // character may still have a public entry of ours to withdraw. The entry can
  // also be someone else's: imported characters keep their original id.
  const announcedBy = [
    getCatalogEntry(characterId)?.fromId,
    ...loadCatalogWireLog()
      .filter((wire) => wire.type === "tc-town:catalog-entry" && wire.entryId === characterId)
      .map((wire) => wire.fromId),
  ].filter((fromId) => fromId !== undefined);
  if (!isPublic && announcedBy.length === 0) return null;

  const identity = await ensureDidIdentity();
  if (!isPublic && !announcedBy.includes(identity.did)) return null;
  await connectCatalogWithTimeout();
  const node = await getNode();
  const unsigned = {
    type: "tc-town:catalog-remove" as const,
    entryId: characterId,
    fromId: identity.did,
    // Peers ignore a removal older than the entry, even if this device's clock was set back.
    timestamp: Math.max(
      Date.now(),
      getLastAnnouncement(characterId, identity.did)?.time ?? 0,
      getPublishState(characterId)?.updatedAt ?? 0,
    ),
  };
  const wire: CatalogRemoveWire = { ...unsigned, signature: await signWireFields(unsigned) };
  return () => {
    if (isOutdatedCatalogWire(wire)) return false;
    node.sendMessage(null, wire, DELIVERY_RELIABLE, CATALOG_ROOM_ID);
    appendCatalogWireLog(wire);
    removeCatalogEntry(characterId);
    return true;
  };
}

/**
 * Stops sharing a character. If it is listed in the public catalog, broadcasts
 * a signed removal so peers drop it from their directory. The local
 * PublishState is removed only after that succeeds: a rejected call leaves the
 * character marked as shared, so it can simply be retried.
 */
export async function unpublishCharacter(characterId: string): Promise<void> {
  if (!getPublishState(characterId)) return;
  let sendRemoval = await prepareRemoval(characterId);

  // No awaits from here on: a publish still in flight either announced itself
  // before this removal, or sees the new count and stops.
  while (sendRemoval && !sendRemoval()) sendRemoval = await prepareRemoval(characterId);
  countSharingChange(characterId);
  clearRepublishBaseline(characterId);
  removePublishState(characterId);
  if (getPublishState(characterId)) throw new Error("The sharing record could not be removed");
}

// --- auto-republish on character edit --------------------------------------------
//
// Watches every locally-published character (via characterStorage's
// subscribeCharacters) and, when its `updatedAt` changes, re-runs
// publishCharacter with the current visibility after a short debounce — so a
// public/unlisted character's catalog listing/payload stays in sync with
// edits without the user having to manually republish. Started eagerly at
// module load: subscribeCharacters() is pure localStorage (no mist node
// init), so this costs nothing until a published character is actually
// edited, at which point publishCharacter() lazily connects as normal.

const republishBaseline = new Map<string, string>();
const republishTimers = new Map<string, ReturnType<typeof setTimeout>>();

function markRepublishBaseline(characterId: string, updatedAt: string): void {
  republishBaseline.set(characterId, updatedAt);
}

function clearRepublishBaseline(characterId: string): void {
  republishBaseline.delete(characterId);
  const timer = republishTimers.get(characterId);
  if (timer) {
    clearTimeout(timer);
    republishTimers.delete(characterId);
  }
}

function scheduleAutoRepublish(state: PublishState, updatedAt: string): void {
  markRepublishBaseline(state.characterId, updatedAt);
  const existingTimer = republishTimers.get(state.characterId);
  if (existingTimer) clearTimeout(existingTimer);
  republishTimers.set(
    state.characterId,
    setTimeout(() => {
      republishTimers.delete(state.characterId);
      // The visibility may have changed since this was scheduled.
      const current = getPublishState(state.characterId);
      if (!current) return;
      void publishCharacter(state.characterId, current.visibility).catch((error) => {
        console.warn("catalog: auto-republish failed", state.characterId, error);
      });
    }, REPUBLISH_DEBOUNCE_MS),
  );
}

subscribeCharacters(() => {
  for (const state of listPublished()) {
    const character = getCharacter(state.characterId);
    if (!character) continue;
    if (isVaultRefresh()) {
      markRepublishBaseline(state.characterId, character.updatedAt);
      continue;
    }
    if (republishBaseline.get(state.characterId) === character.updatedAt) continue;
    scheduleAutoRepublish(state, character.updatedAt);
  }
});

// --- consuming: connect / disconnect from the catalog room -----------------------

let connectPromise: Promise<void> | null = null;
let unsubscribeEvent: (() => void) | null = null;
let catalogNode: Awaited<ReturnType<typeof getNode>> | null = null;
let connectionGeneration = 0;

async function handleEntryWire(wire: CatalogEntryWire): Promise<void> {
  if (!isWellFormedEntryWire(wire)) return;
  if (!(await verifyWire(wire))) {
    console.warn("catalog: discarding entry wire with invalid signature", wire.entryId);
    return;
  }
  const existing = getCatalogEntry(wire.entryId);
  if (existing && existing.fromId !== wire.fromId) return; // first-seen wins
  if (isOutdatedCatalogWire(wire)) return;
  upsertCatalogEntry({
    entryId: wire.entryId,
    name: wire.name,
    summary: wire.summary,
    hasVrm: wire.hasVrm,
    cid: wire.cid,
    vrmCid: wire.vrmCid,
    fromId: wire.fromId,
    fromName: wire.fromName,
    publishedAt: wire.publishedAt,
    updatedAt: wire.updatedAt,
    receivedAt: Date.now(),
  });
  appendCatalogWireLog(wire);
}

async function handleRemoveWire(wire: CatalogRemoveWire): Promise<void> {
  if (typeof wire.entryId !== "string" || wire.entryId === "" || !Number.isFinite(wire.timestamp)) return;
  if (!(await verifyWire(wire))) {
    console.warn("catalog: discarding remove wire with invalid signature", wire.entryId);
    return;
  }
  if (isOutdatedCatalogWire(wire)) return;
  // Author-only, mirrors tc-chat's applyPostDelete.
  if (getCatalogEntry(wire.entryId)?.fromId === wire.fromId) removeCatalogEntry(wire.entryId);
  // Recorded even if the entry isn't listed here: a peer that missed the removal may still replay it.
  appendCatalogWireLog(wire);
}

/**
 * Joins the catalog room, starts listening for entry/remove/history-request
 * wires, and broadcasts a one-shot history request so any peer already
 * holding a wire log replays it here (mirrors tc-chat's useHistorySync).
 * Idempotent — safe to call repeatedly (e.g. once per view that needs the
 * catalog); a second call while already connecting/connected returns the
 * same in-flight/resolved promise.
 */
export async function connectCatalog(): Promise<void> {
  if (connectPromise) return connectPromise;
  const generation = ++connectionGeneration;
  function checkCurrent() {
    if (generation !== connectionGeneration) throw new Error("Catalog connection cancelled");
  }
  connectPromise = (async () => {
    const node = await getNode();
    checkCurrent();
    catalogNode = node;
    await node.joinRoomAsync(CATALOG_ROOM_ID);
    checkCurrent();

    const answeredAt = new Map<string, number>();

    function replayHistoryTo(requesterNodeId: string) {
      const now = Date.now();
      if (now - (answeredAt.get(requesterNodeId) ?? 0) < ANSWER_THROTTLE_MS) return;
      answeredAt.set(requesterNodeId, now);
      const log = loadCatalogWireLog();
      if (log.length === 0) return;
      // A little jitter so multiple responders don't burst simultaneously.
      setTimeout(() => {
        if (generation !== connectionGeneration) return;
        for (const wire of log) {
          // Older signed entries carry the model CID in the announcement itself.
          // Relay these only after checking the referenced model locally.
          if (wire.type === "tc-town:catalog-entry" && wire.vrmCid && !checkedVrmCids.has(wire.vrmCid)) continue;
          node.sendMessage(requesterNodeId, wire, DELIVERY_RELIABLE, CATALOG_ROOM_ID);
        }
      }, Math.random() * 400);
    }

    unsubscribeEvent = subscribeEvent((eventType, fromId, payload, roomId) => {
      if (!isRawEvent(eventType)) return;
      if (roomId && roomId !== CATALOG_ROOM_ID) return; // not this room's traffic
      const decoded = decodeRawPayload(payload) as
        | CatalogEntryWire
        | CatalogRemoveWire
        | CatalogHistoryRequestWire
        | null;
      if (!decoded || typeof decoded !== "object") return;
      if (decoded.type === "tc-town:catalog-entry") {
        void handleEntryWire(decoded as CatalogEntryWire);
      } else if (decoded.type === "tc-town:catalog-remove") {
        void handleRemoveWire(decoded as CatalogRemoveWire);
      } else if (decoded.type === "tc-town:catalog-history-request") {
        if (fromId === localNodeId()) return; // ignore our own broadcast echo
        replayHistoryTo(fromId);
      }
    });

    // Ask once, after the wire listener above has had time to be registered.
    setTimeout(() => {
      if (generation !== connectionGeneration) return;
      // Receivers don't use fromId, so browsing still works without a readable DID.
      void ensureDidIdentity().then((identity) => identity.did, () => "").then((fromId) => {
        if (generation !== connectionGeneration) return;
        const request: CatalogHistoryRequestWire = {
          type: "tc-town:catalog-history-request",
          fromId,
          timestamp: Date.now(),
        };
        node.sendMessage(null, request, DELIVERY_RELIABLE, CATALOG_ROOM_ID);
      });
    }, HISTORY_REQUEST_DELAY_MS);
  })().catch((error) => {
    // Let the next call try again instead of returning this failure forever.
    if (generation === connectionGeneration) connectPromise = null;
    throw error;
  });
  return connectPromise;
}

/** Leaves only the catalog room, keeping the shared node active. No-op if never connected. */
export function disconnectCatalog(): void {
  if (unsubscribeEvent) {
    unsubscribeEvent();
    unsubscribeEvent = null;
  }
  connectionGeneration++;
  connectPromise = null;
  const node = catalogNode;
  catalogNode = null;
  try {
    node?.leaveRoom(CATALOG_ROOM_ID);
  } catch (error) {
    console.warn("catalog: failed to leave catalog room", error);
  }
}

// --- fetching + importing a catalog payload --------------------------------------

/** Fetches and defensively parses a CatalogPayloadV1 by its mist CID (e.g. from a CatalogEntry or a share link). Returns null on any failure — a bad/foreign CID never throws. */
export async function fetchCatalogPayload(cid: string): Promise<CatalogPayloadV1 | null> {
  if (!cid) return null;
  try {
    await getNode(); // storage_get needs the mistlib wasm runtime initialized, independent of room membership
    const bytes = await storage_get(cid);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return coerceCatalogPayload(parsed);
  } catch (error) {
    console.warn("catalog: failed to fetch catalog payload", cid, error);
    return null;
  }
}

/**
 * Downloads a catalog VRM into memory only — nothing is written to the shared
 * library, IndexedDB or the Vault. Returns null unless redistribution is
 * allowed. This is the path for *displaying* someone else's character; saving
 * is importCatalogVrmModel, which only runs on an explicit import.
 */
export async function fetchCatalogVrmBytes(cid: string): Promise<Uint8Array | null> {
  await getNode();
  const bytes = await storage_get(cid);
  if (!evaluateVrmRedistribution(bytes).allowed) return null;
  checkedVrmCids.add(cid);
  return bytes;
}

/** Downloads a catalog VRM and saves it only with confirmed redistribution permission. Persists to the shared library, so call it only for an explicit user import. */
export async function importCatalogVrmModel(cid: string, fileName: string) {
  const bytes = await fetchCatalogVrmBytes(cid);
  if (!bytes) return null;
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return importVrmFile(new File([buffer], fileName || "avatar.vrm", { type: "model/gltf-binary" }));
}

/**
 * Imports a fetched catalog payload: the bundled world setting first (so
 * `worldId` resolves immediately), then the character itself, reusing
 * lib/exportImport.ts's existing import path (upsert-by-id, defensive avatar
 * resolution). If the avatar is a VRM not already in the shared library
 * (checksum miss) and the payload carries `vrmCid`, fetches the raw bytes and
 * imports them into the shared VRM library, then re-links the character's
 * avatar to it.
 */
export async function importCatalogEntry(
  payload: CatalogPayloadV1,
): Promise<{ characterId: string; missingVrm: boolean; vrmBlocked: boolean }> {
  if (payload.world) importWorldSettings([payload.world]);
  let vrmBlocked = payload.vrmWithheld === true;
  const result = await importExportedCharacters([payload.character], (bytes) => {
    const { allowed } = evaluateVrmRedistribution(bytes);
    if (!allowed) vrmBlocked = true;
    return allowed;
  });
  const characterId = payload.character.id;
  let missingVrm = result.missingVrm > 0;

  if (missingVrm && payload.vrmCid && payload.character.avatar?.kind === "vrm") {
    try {
      const fileName = payload.character.avatar.fileName || "avatar.vrm";
      const info = await importCatalogVrmModel(payload.vrmCid, fileName);
      if (!info) return { characterId, missingVrm, vrmBlocked: true };
      const character = getCharacter(characterId);
      if (character) {
        saveCharacter({
          ...character,
          avatar: { kind: "vrm", blobKey: info.id, checksum: info.checksum, fileName },
        });
        missingVrm = false;
        vrmBlocked = false;
      }
    } catch (error) {
      console.warn("catalog: failed to import vrm bytes for", characterId, error);
    }
  }

  return { characterId, missingVrm, vrmBlocked };
}

/**
 * Fetches + imports a catalog payload by CID. Shared by CatalogView (the
 * directory grid and the share-link box) and PlazaStage's actor popover so
 * every import entry point uses the exact same fetch/import path and
 * success/failure messaging.
 */
export async function fetchAndImportCatalogCid(
  cid: string,
): Promise<{ name: string; missingVrm: boolean; vrmBlocked: boolean; characterId: string }> {
  const payload = await fetchCatalogPayload(cid);
  if (!payload) throw new Error("データを取得できませんでした。相手がオフラインか、リンクが正しくない可能性があります。");
  const result = await importCatalogEntry(payload);
  return {
    name: payload.character.sheet?.name || "（無名のキャラクター）",
    missingVrm: result.missingVrm,
    vrmBlocked: result.vrmBlocked,
    characterId: result.characterId,
  };
}

/** Shortens a peer/DID id for display (e.g. a catalog entry's author) when no display name is set. */
export function shortenPeerId(id: string): string {
  if (!id) return "不明";
  return id.length <= 16 ? id : `${id.slice(0, 10)}…${id.slice(-4)}`;
}

// --- share links -------------------------------------------------------------------

/** Builds a direct link to a published payload's CID (works for both public and unlisted publishes). */
export function shareLinkForCid(cid: string): string {
  return `${location.origin}${location.pathname}#catalog=${encodeURIComponent(cid)}`;
}

const BARE_CID_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Accepts either a full share URL (containing `#catalog=<cid>`) or a bare CID; returns the CID, or null if nothing recognizable was found. */
export function parseCatalogShareInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const marker = "#catalog=";
  const markerIndex = trimmed.indexOf(marker);
  if (markerIndex !== -1) {
    const rest = trimmed.slice(markerIndex + marker.length).split(/[&#]/)[0]?.trim();
    if (!rest) return null;
    try {
      const decoded = decodeURIComponent(rest);
      return decoded && !/\s/.test(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }

  // Not a share URL — only accept it as a bare CID if it can't be mistaken
  // for some other kind of link/text (no whitespace, no scheme separator).
  if (/\s/.test(trimmed) || trimmed.includes("://")) return null;
  return BARE_CID_PATTERN.test(trimmed) ? trimmed : null;
}

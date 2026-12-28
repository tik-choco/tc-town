// Local persistence for the character catalog: what I've published
// (tc-town:catalog-published-v1), what the network has told me is public
// (tc-town:catalog-directory-v1), a replayable log of signed catalog wires
// for late-joiner history sync (tc-town:catalog-wirelog-v1), when
// entries were withdrawn (tc-town:catalog-removals-v1), and this
// device's author display name (tc-town:catalog-profile-v1). Same
// defensive-parse + subscribe/notify pattern as lib/worlds.ts. Nothing here
// touches the P2P layer — see lib/catalog.ts for that — so this module is
// free to import from anywhere without pulling in mistlib.

import type {
  CatalogEntry,
  CatalogProfile,
  PublishState,
  PublishVisibility,
  SignedCatalogWire,
} from "./catalogTypes";
import { keyedItems, trackMutation } from './vault/changeTracker';

const PUBLISHED_KEY = "tc-town:catalog-published-v1";
const DIRECTORY_KEY = "tc-town:catalog-directory-v1";
const WIRELOG_KEY = "tc-town:catalog-wirelog-v1";
const REMOVALS_KEY = "tc-town:catalog-removals-v1";
const PROFILE_KEY = "tc-town:catalog-profile-v1";
/** Applies to entries and removals separately, so neither can push the other out. */
const MAX_WIRE_LOG = 600;
// Anyone can sign removals for made-up entries, and localStorage is shared with
// the user's own characters, so this needs some limit too.
const MAX_REMOVAL_TIMES = 10_000;
// The directory learns entries from whatever the network tells it, with no
// upper bound of its own — an active swarm could grow it indefinitely.
// receivedAt is refreshed on every upsert (new publish or re-learn of an
// existing entry), so it doubles as a recency signal: evict the
// least-recently-received entries once the cap is exceeded.
const MAX_DIRECTORY_ENTRIES = 500;

function isStringField(value: unknown): value is string {
  return typeof value === "string";
}

function isNumberField(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

// --- published (my characters) ------------------------------------------------

/** Exported for tests — sanitizes one parsed PublishState record the same defensive way as storage reads. */
export function coercePublishState(value: unknown): PublishState | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (!isStringField(p.characterId) || p.characterId === "") return null;
  if (p.visibility !== "public" && p.visibility !== "unlisted") return null;
  if (!isStringField(p.cid) || p.cid === "") return null;
  const now = Date.now();
  return {
    characterId: p.characterId,
    visibility: p.visibility as PublishVisibility,
    cid: p.cid,
    vrmCid: isStringField(p.vrmCid) ? p.vrmCid : undefined,
    ...(p.vrmWithheld === true ? { vrmWithheld: true } : {}),
    publishedAt: isNumberField(p.publishedAt) ? p.publishedAt : now,
    updatedAt: isNumberField(p.updatedAt) ? p.updatedAt : now,
  };
}

function readPublished(): PublishState[] {
  try {
    const raw = localStorage.getItem(PUBLISHED_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PublishState[] = [];
    for (const entry of parsed) {
      const state = coercePublishState(entry);
      if (state) out.push(state);
    }
    return out;
  } catch {
    return [];
  }
}

function writePublished(states: PublishState[]): void {
  try {
    const before = readPublished();
    trackMutation('published', keyedItems(before, (item) => item.characterId, (item) => item.updatedAt), keyedItems(states, (item) => item.characterId, (item) => item.updatedAt), { key: PUBLISHED_KEY, value: JSON.stringify(states) });
  } catch (error) {
    console.warn("catalogStore: failed to persist published state", error);
  }
  notifyPublished();
}

const publishedListeners = new Set<() => void>();
function notifyPublished(): void {
  for (const listener of publishedListeners) {
    try {
      listener();
    } catch (error) {
      console.warn("catalogStore: published listener threw", error);
    }
  }
}

export function subscribePublished(listener: () => void): () => void {
  ensureStorageListener();
  publishedListeners.add(listener);
  return () => {
    publishedListeners.delete(listener);
  };
}

export function listPublished(): PublishState[] {
  return readPublished();
}

export function getPublishState(characterId: string): PublishState | null {
  return readPublished().find((s) => s.characterId === characterId) ?? null;
}

export function upsertPublishState(state: PublishState): void {
  const all = readPublished();
  const index = all.findIndex((s) => s.characterId === state.characterId);
  if (index === -1) all.push(state);
  else all[index] = state;
  writePublished(all);
}

export function removePublishState(characterId: string): void {
  const all = readPublished();
  const remaining = all.filter((s) => s.characterId !== characterId);
  if (remaining.length === all.length) return;
  writePublished(remaining);
}

// --- directory (learned public catalog) ---------------------------------------

/** Exported for tests — sanitizes one parsed CatalogEntry record the same defensive way as storage reads. */
export function coerceCatalogEntry(value: unknown): CatalogEntry | null {
  if (!value || typeof value !== "object") return null;
  const e = value as Record<string, unknown>;
  if (!isStringField(e.entryId) || e.entryId === "") return null;
  if (!isStringField(e.cid) || e.cid === "") return null;
  if (!isStringField(e.fromId) || e.fromId === "") return null;
  const now = Date.now();
  return {
    entryId: e.entryId,
    name: isStringField(e.name) ? e.name : "",
    summary: isStringField(e.summary) ? e.summary : "",
    hasVrm: e.hasVrm === true,
    cid: e.cid,
    vrmCid: isStringField(e.vrmCid) ? e.vrmCid : undefined,
    fromId: e.fromId,
    fromName: isStringField(e.fromName) ? e.fromName : "",
    publishedAt: isNumberField(e.publishedAt) ? e.publishedAt : now,
    updatedAt: isNumberField(e.updatedAt) ? e.updatedAt : now,
    receivedAt: isNumberField(e.receivedAt) ? e.receivedAt : now,
  };
}

function readDirectory(): Record<string, CatalogEntry> {
  try {
    const raw = localStorage.getItem(DIRECTORY_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, CatalogEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = coerceCatalogEntry(value);
      // Guard against a tampered/corrupted map where a key doesn't match its
      // own record's entryId — never trust the key alone.
      if (entry && entry.entryId === key) out[key] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

function writeDirectory(directory: Record<string, CatalogEntry>): void {
  try {
    localStorage.setItem(DIRECTORY_KEY, JSON.stringify(directory));
  } catch (error) {
    console.warn("catalogStore: failed to persist catalog directory", error);
  }
  notifyDirectory();
}

const directoryListeners = new Set<() => void>();
function notifyDirectory(): void {
  for (const listener of directoryListeners) {
    try {
      listener();
    } catch (error) {
      console.warn("catalogStore: directory listener threw", error);
    }
  }
}

export function subscribeCatalogDirectory(listener: () => void): () => void {
  ensureStorageListener();
  directoryListeners.add(listener);
  return () => {
    directoryListeners.delete(listener);
  };
}

/** Every known public-catalog entry, most recently published first. */
export function listCatalogEntries(): CatalogEntry[] {
  return Object.values(readDirectory()).sort((a, b) => b.publishedAt - a.publishedAt);
}

export function getCatalogEntry(entryId: string): CatalogEntry | null {
  return readDirectory()[entryId] ?? null;
}

/** Evicts the least-recently-received entries in place once the directory exceeds MAX_DIRECTORY_ENTRIES. Exported for tests. */
export function evictOldestDirectoryEntries(directory: Record<string, CatalogEntry>): void {
  const entries = Object.values(directory);
  if (entries.length <= MAX_DIRECTORY_ENTRIES) return;
  entries
    .sort((a, b) => a.receivedAt - b.receivedAt)
    .slice(0, entries.length - MAX_DIRECTORY_ENTRIES)
    .forEach((entry) => delete directory[entry.entryId]);
}

export function upsertCatalogEntry(entry: CatalogEntry): void {
  const directory = readDirectory();
  directory[entry.entryId] = entry;
  evictOldestDirectoryEntries(directory);
  writeDirectory(directory);
}

export function removeCatalogEntry(entryId: string): void {
  const directory = readDirectory();
  if (!(entryId in directory)) return;
  delete directory[entryId];
  writeDirectory(directory);
}

// --- wire log (history replay) -------------------------------------------------

function readWireLog(): SignedCatalogWire[] {
  try {
    const raw = localStorage.getItem(WIRELOG_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SignedCatalogWire[]) : [];
  } catch {
    return [];
  }
}

function writeWireLog(log: SignedCatalogWire[]): void {
  try {
    localStorage.setItem(WIRELOG_KEY, JSON.stringify(log));
  } catch (error) {
    console.warn("catalogStore: failed to persist catalog wire log", error);
  }
}

export function loadCatalogWireLog(): SignedCatalogWire[] {
  return readWireLog();
}

// --- removal times ---------------------------------------------------------------

/** Author did:key -> entryId -> time of the author's newest removal. */
type RemovalTimes = Map<string, Map<string, number>>;

function readRemovalTimes(): RemovalTimes {
  const times: RemovalTimes = new Map();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(REMOVALS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return times;
    for (const author of parsed) {
      if (!Array.isArray(author) || !isStringField(author[0]) || !Array.isArray(author[1])) continue;
      const removals = author[1].filter((removal): removal is [string, number] =>
        Array.isArray(removal) && isStringField(removal[0]) && isNumberField(removal[1]));
      if (removals.length > 0) times.set(author[0], new Map(removals));
    }
  } catch {
    // Unreadable: start over, like the other records here.
  }
  return times;
}

/**
 * Remembers when entries were withdrawn, long after the removal itself has
 * left the wire log, so a replayed older entry is still recognized.
 */
function recordRemovalTimes(wires: SignedCatalogWire[]): void {
  const times = readRemovalTimes();
  let changed = false;
  for (const wire of wires) {
    if (wire.type !== "tc-town:catalog-remove" || !isNumberField(wire.timestamp)) continue;
    const removals = times.get(wire.fromId) ?? new Map<string, number>();
    if ((removals.get(wire.entryId) ?? -Infinity) >= wire.timestamp) continue;
    removals.set(wire.entryId, wire.timestamp);
    times.set(wire.fromId, removals);
    changed = true;
  }
  if (!changed) return;

  let excess = -MAX_REMOVAL_TIMES;
  for (const removals of times.values()) excess += removals.size;
  for (; excess > 0; excess--) {
    // Forget the oldest record of whoever has the most, so that a flood of
    // removals by one author doesn't erase what is known about the others.
    const largest = [...times.values()].reduce((a, b) => (b.size > a.size ? b : a));
    largest.delete(largest.keys().next().value!);
  }
  try {
    localStorage.setItem(REMOVALS_KEY, JSON.stringify([...times].map(([fromId, removals]) => [fromId, [...removals]])));
  } catch (error) {
    console.warn("catalogStore: failed to persist catalog removal times", error);
  }
}

/**
 * Records a signed catalog wire for later replay to late joiners (see
 * lib/catalog.ts's connectCatalog). Entry/remove wires are upserted rather
 * than appended verbatim: a late joiner only needs each entry's CURRENT state
 * (its latest entry-wire, or a remove-wire tombstone), not every edit that
 * ever produced it. An `entryId` has at most one entry-wire, but a removal
 * only replaces, and is only replaced by, wires of the same author: anyone can
 * sign a removal for any id, and it must not affect another author's entry.
 * Removal times are also kept separately, beyond this log's cap.
 */
export function appendCatalogWireLog(wire: SignedCatalogWire): void {
  const log = readWireLog();
  // Includes the logged ones: they may be about to leave the log, and older
  // versions recorded removals nowhere else.
  recordRemovalTimes([...log, wire]);
  const next = log.filter((w) =>
    w.entryId !== wire.entryId ||
    (w.fromId !== wire.fromId && (w.type === "tc-town:catalog-remove" || wire.type === "tc-town:catalog-remove")));
  next.push(wire);
  const sameType = next.filter((w) => w.type === wire.type);
  const dropped = new Set(sameType.slice(0, Math.max(0, sameType.length - MAX_WIRE_LOG)));
  writeWireLog(next.filter((w) => !dropped.has(w)));
}

/** The newest announcement known for this entry by this author, or null. */
export function getLastAnnouncement(entryId: string, fromId: string): { time: number; removed: boolean } | null {
  const wire = readWireLog().find((w) => w.entryId === entryId && w.fromId === fromId);
  const listed = getCatalogEntry(entryId);
  // Each of these is trimmed independently, so any of them may lack the entry.
  const removedAt = Math.max(
    wire?.type === "tc-town:catalog-remove" ? wire.timestamp : -Infinity,
    readRemovalTimes().get(fromId)?.get(entryId) ?? -Infinity,
  );
  const listedAt = Math.max(
    wire?.type === "tc-town:catalog-entry" ? wire.updatedAt : -Infinity,
    listed?.fromId === fromId ? listed.updatedAt : -Infinity,
  );
  const time = Math.max(removedAt, listedAt);
  return time === -Infinity ? null : { time, removed: removedAt >= listedAt };
}

/**
 * Whether the same author is known to have announced something newer about the
 * entry. Peers replay whatever they last saw, so wires can arrive long after
 * they were superseded. A removal wins over an entry of the same time.
 */
export function isOutdatedCatalogWire(wire: SignedCatalogWire): boolean {
  const last = getLastAnnouncement(wire.entryId, wire.fromId);
  if (!last) return false;
  if (wire.type === "tc-town:catalog-remove") return wire.timestamp < last.time;
  return wire.updatedAt < last.time || (last.removed && wire.updatedAt === last.time);
}

// --- profile (author display name) ---------------------------------------------

/** Exported for tests — sanitizes one parsed CatalogProfile record the same defensive way as storage reads. */
export function coerceCatalogProfile(value: unknown): CatalogProfile {
  const base: CatalogProfile = { displayName: "" };
  if (!value || typeof value !== "object") return base;
  const p = value as Record<string, unknown>;
  return { displayName: isStringField(p.displayName) ? p.displayName : base.displayName };
}

function readProfile(): CatalogProfile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return { displayName: "" };
    return coerceCatalogProfile(JSON.parse(raw));
  } catch {
    return { displayName: "" };
  }
}

function writeProfile(profile: CatalogProfile): void {
  try {
    const before = readProfile();
    trackMutation('profile', [{ id: 'profile', value: before }], [{ id: 'profile', value: profile }], { key: PROFILE_KEY, value: JSON.stringify(profile) });
  } catch (error) {
    console.warn("catalogStore: failed to persist catalog profile", error);
  }
  notifyProfile();
}

const profileListeners = new Set<() => void>();
function notifyProfile(): void {
  for (const listener of profileListeners) {
    try {
      listener();
    } catch (error) {
      console.warn("catalogStore: profile listener threw", error);
    }
  }
}

export function subscribeCatalogProfile(listener: () => void): () => void {
  ensureStorageListener();
  profileListeners.add(listener);
  return () => {
    profileListeners.delete(listener);
  };
}

export function getCatalogProfile(): CatalogProfile {
  return readProfile();
}

export function setCatalogProfile(profile: CatalogProfile): void {
  writeProfile({ displayName: profile.displayName ?? "" });
}

// --- cross-tab sync -------------------------------------------------------------

let storageListenerWindow: Window | undefined;
function ensureStorageListener(): void {
  if (typeof window === "undefined" || storageListenerWindow === window) return;
  storageListenerWindow = window;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === PUBLISHED_KEY) notifyPublished();
    else if (event.key === DIRECTORY_KEY) notifyDirectory();
    else if (event.key === PROFILE_KEY) notifyProfile();
  });
}

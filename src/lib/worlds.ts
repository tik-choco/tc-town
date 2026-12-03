// World-setting data model — lets tc-town manage multiple "world settings"
// (時代・場所・社会・雰囲気・ルールなど自由記述) that a character can
// optionally opt into to deepen their persona. Same pattern as
// characterStorage.ts: a single localStorage array (JSON, parsed
// defensively — never trust stored content), CRUD helpers that fan out a
// same-tab listener notification, and a cross-tab `storage` event listener so
// open views refresh when worlds change elsewhere.

import { keyedItems, trackMutation } from './vault/changeTracker';

const STORAGE_KEY = "tc-town:worlds";

function worldItems(worlds: WorldSetting[]) {
  return keyedItems(worlds, (world) => world.id, (world) => Date.parse(world.updatedAt) || 0);
}

export interface WorldSetting {
  id: string;
  name: string;
  /** 世界の説明 — 時代、場所、社会、雰囲気、ルールなど自由記述 */
  description: string;
  createdAt: string;
  updatedAt: string;
}

// --- Defensive parsing ------------------------------------------------------

function isStringField(value: unknown): value is string {
  return typeof value === "string";
}

/** Exported for lib/exportImport.ts — sanitizes one parsed world record (import file or storage) the same defensive way. */
export function coerceWorld(value: unknown): WorldSetting | null {
  if (!value || typeof value !== "object") return null;
  const w = value as Record<string, unknown>;
  if (typeof w.id !== "string" || w.id === "") return null;
  const now = new Date().toISOString();
  return {
    id: w.id,
    name: isStringField(w.name) ? w.name : "",
    description: isStringField(w.description) ? w.description : "",
    createdAt: isStringField(w.createdAt) ? w.createdAt : now,
    updatedAt: isStringField(w.updatedAt) ? w.updatedAt : now,
  };
}

let lastReadFailed = false;

/** True when the most recent read of the stored worlds failed (storage unavailable or unreadable data). */
export function worldsLoadFailed(): boolean {
  return lastReadFailed;
}

function readAll(): WorldSetting[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    lastReadFailed = false;
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: WorldSetting[] = [];
    for (const entry of parsed) {
      const world = coerceWorld(entry);
      if (world) out.push(world);
    }
    return out;
  } catch {
    lastReadFailed = true;
    return [];
  }
}

/** Returns false when the worlds could not be persisted (e.g. storage full or unavailable). */
function writeAll(worlds: WorldSetting[]): boolean {
  try {
    const before = readAll();
    trackMutation('worlds', worldItems(before), worldItems(worlds), { key: STORAGE_KEY, value: JSON.stringify(worlds) });
  } catch (error) {
    console.warn("worlds: failed to persist world settings", error);
    return false;
  }
  notify();
  return true;
}

// --- Subscribe / notify -----------------------------------------------------

const listeners = new Set<() => void>();
let storageListenerWindow: Window | undefined;

function ensureStorageListener(): void {
  if (typeof window === "undefined" || storageListenerWindow === window) return;
  storageListenerWindow = window;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) notify();
  });
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("worlds: listener threw", error);
    }
  }
}

/**
 * Subscribes to any change to the world-setting set (create/save/delete in
 * this tab, or a `storage` event from another tab). Returns an unsubscribe fn.
 */
export function subscribeWorlds(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// --- CRUD -------------------------------------------------------------------

export function listWorlds(): WorldSetting[] {
  return readAll();
}

export function getWorld(id: string | undefined | null): WorldSetting | undefined {
  if (!id) return undefined;
  return readAll().find((w) => w.id === id);
}

/** Returns false when the change could not be persisted. */
export function saveWorld(world: WorldSetting): boolean {
  const all = readAll();
  const next: WorldSetting = { ...world, updatedAt: new Date().toISOString() };
  const index = all.findIndex((w) => w.id === world.id);
  if (index === -1) {
    all.push(next);
  } else {
    all[index] = next;
  }
  return writeAll(all);
}

/** Returns false when the deletion could not be persisted. */
export function deleteWorld(id: string): boolean {
  const all = readAll();
  const remaining = all.filter((w) => w.id !== id);
  if (remaining.length === all.length) return true;
  return writeAll(remaining);
}

function generateId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `world-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createWorld(name: string): WorldSetting {
  const now = new Date().toISOString();
  const world: WorldSetting = {
    id: generateId(),
    name: name.trim(),
    description: "",
    createdAt: now,
    updatedAt: now,
  };
  const all = readAll();
  all.push(world);
  writeAll(all);
  return world;
}

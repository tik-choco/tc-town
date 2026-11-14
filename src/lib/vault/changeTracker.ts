import { writeStorage } from './storageTransaction';

export const COLLECTIONS = [
  'characters', 'worlds', 'conversations', 'published', 'profile',
  'evaluations', 'characterEvaluations', 'vrmModels',
] as const;
export type Collection = typeof COLLECTIONS[number];
export type Item = { id: string; value: unknown; time?: number };
export type Tombstones = Record<Collection, Record<string, number>>;
type Entry = { hash: string | null; updatedAt: number };
type Metadata = {
  v: 1;
  baseline: number;
  records: Record<Collection, Record<string, Entry>>;
  tombstones: Tombstones;
  origin: 'local' | 'apply' | 'scan';
  appliedCharacters?: string;
};

const KEY = 'tc-town:vault-record-meta-v1';
export const TRANSCRIPT_EVENT_KEY = 'tc-town:conversation-persisted-v1';
export const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const listeners = new Set<() => void>();
let listeningWindow: Window | undefined;
let refreshing = false;

export function isVaultRefresh(): boolean { return refreshing; }

export function withVaultRefresh(fn: () => void): void {
  const previous = refreshing;
  refreshing = true;
  try { fn(); } finally { refreshing = previous; }
}

export function wasVaultApply(value: string | null): boolean {
  if (value === null) return false;
  return readMetadata().appliedCharacters === fingerprint(value);
}

function emptyGroups<T>(): Record<Collection, Record<string, T>> {
  return Object.fromEntries(COLLECTIONS.map((name) => [name, Object.create(null)])) as Record<Collection, Record<string, T>>;
}

function emptyMetadata(): Metadata {
  return { v: 1, baseline: Date.now(), records: emptyGroups(), tombstones: emptyGroups(), origin: 'scan' };
}

export function readMetadata(): Metadata {
  const empty = emptyMetadata();
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Metadata | null;
    if (!parsed || parsed.v !== 1 || !parsed.records || !parsed.tombstones) return empty;
    if (validTime(parsed.baseline)) empty.baseline = parsed.baseline;
    if (typeof parsed.appliedCharacters === 'string') empty.appliedCharacters = parsed.appliedCharacters;
    for (const name of COLLECTIONS) {
      for (const [id, entry] of Object.entries(parsed.records[name] ?? {})) {
        if (entry && (entry.hash === null || typeof entry.hash === 'string') && validTime(entry.updatedAt)) {
          empty.records[name][id] = entry;
        }
      }
      for (const [id, time] of Object.entries(parsed.tombstones[name] ?? {})) {
        if (validTime(time)) empty.tombstones[name][id] = time;
      }
    }
  } catch { /* start from the records currently in storage */ }
  return empty;
}

function writeMetadata(meta: Metadata, origin: Metadata['origin']): void {
  meta.origin = origin;
  localStorage.setItem(KEY, JSON.stringify(meta));
}

export function initializeMetadata(): void {
  const meta = readMetadata();
  const raw = localStorage.getItem(KEY);
  let baseline: unknown;
  try { baseline = raw ? JSON.parse(raw)?.baseline : undefined; } catch { /* reset corrupt metadata */ }
  if (baseline !== meta.baseline) writeMetadata(meta, 'scan');
}

export function validTime(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= Date.now() + 366 * 86_400_000;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function fingerprint(value: unknown): string {
  const text = canonical(value);
  let a = 2166136261;
  let b = 2246822519;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b ^ text.charCodeAt(i), 3266489917);
  }
  return `${a >>> 0}:${b >>> 0}:${text.length}`;
}

function timestamp(previous = 0): number {
  return Math.max(Date.now(), previous + 1);
}

function initialTime(item: Item, baseline: number): number {
  return Math.max(baseline, validTime(item.time) ? item.time : 0);
}

function emit(): void {
  for (const listener of listeners) {
    try { listener(); } catch (error) { console.warn('vault change listener failed', error); }
  }
}

export function signalVaultChange(): void { emit(); }

export function trackMutation(name: Collection, before: Item[], after: Item[], persist?: { key: string; value: string }): void {
  const meta = readMetadata();
  const records = meta.records[name];
  const tombstones = meta.tombstones[name];
  const old = new Map(before.map((item) => [item.id, item]));
  const next = new Map(after.map((item) => [item.id, item]));
  let changed = false;
  for (const item of before) {
    if (!Object.hasOwn(records, item.id)) records[item.id] = { hash: fingerprint(item.value), updatedAt: initialTime(item, meta.baseline) };
    if (!next.has(item.id)) {
      tombstones[item.id] = timestamp(Math.max(records[item.id].updatedAt, tombstones[item.id] ?? 0));
      delete records[item.id];
      changed = true;
    }
  }
  for (const item of after) {
    const hash = fingerprint(item.value);
    const prior = old.get(item.id);
    if (!prior || fingerprint(prior.value) !== hash) {
      records[item.id] = { hash, updatedAt: timestamp(Math.max(records[item.id]?.updatedAt ?? 0, tombstones[item.id] ?? 0, initialTime(item, meta.baseline))) };
      delete tombstones[item.id];
      changed = true;
    }
  }
  meta.origin = 'local';
  if (persist) writeStorage([[persist.key, persist.value], [KEY, JSON.stringify(meta)]]);
  else if (changed) writeMetadata(meta, 'local');
  if (changed) emit();
}

export function touchRecord(name: Collection, id: string, persist?: { key: string; value: string }): void {
  const meta = readMetadata();
  const old = meta.records[name][id]?.updatedAt ?? 0;
  meta.records[name][id] = { hash: null, updatedAt: timestamp(Math.max(old, meta.tombstones[name][id] ?? 0)) };
  delete meta.tombstones[name][id];
  meta.origin = 'local';
  if (persist) writeStorage([[persist.key, persist.value], [KEY, JSON.stringify(meta)]]);
  else writeMetadata(meta, 'local');
  emit();
}

export function prepareDeletion(name: Collection, id: string, oldTime = 0): string {
  const meta = readMetadata();
  meta.tombstones[name][id] = timestamp(Math.max(validTime(oldTime) ? oldTime : 0, meta.baseline, meta.records[name][id]?.updatedAt ?? 0, meta.tombstones[name][id] ?? 0));
  delete meta.records[name][id];
  meta.origin = 'local';
  return JSON.stringify(meta);
}

export function deleteRecord(name: Collection, id: string, oldTime = 0, persist?: { key: string; value: string }): void {
  const value = prepareDeletion(name, id, oldTime);
  if (persist) writeStorage([[persist.key, persist.value], [KEY, value]]);
  else localStorage.setItem(KEY, value);
  emit();
}

export function reconcile(items: Record<Collection, Item[]>): { records: Metadata['records']; tombstones: Tombstones } {
  const meta = readMetadata();
  const cutoff = Date.now() - RETENTION_MS;
  for (const name of COLLECTIONS) {
    const seen = new Set(items[name].map((item) => item.id));
    for (const id of Object.keys(meta.records[name])) {
      if (!seen.has(id)) {
        meta.tombstones[name][id] = timestamp(Math.max(meta.records[name][id].updatedAt, meta.tombstones[name][id] ?? 0));
        delete meta.records[name][id];
      }
    }
    for (const item of items[name]) {
      const hash = fingerprint(item.value);
      const old = meta.records[name][item.id];
      if (!old) meta.records[name][item.id] = { hash, updatedAt: initialTime(item, meta.baseline) };
      else if (old.hash === null) old.hash = hash;
      else if (old.hash !== hash) meta.records[name][item.id] = { hash, updatedAt: timestamp(Math.max(old.updatedAt, validTime(item.time) ? item.time : 0)) };
      delete meta.tombstones[name][item.id];
    }
    for (const [id, time] of Object.entries(meta.tombstones[name])) if (time < cutoff) delete meta.tombstones[name][id];
  }
  writeMetadata(meta, 'scan');
  return { records: meta.records, tombstones: meta.tombstones };
}

export function prepareMetadata(items: Record<Collection, Item[]>, times: Record<Collection, Record<string, number>>, tombstones: Tombstones, characters: string, skipped: Record<Collection, Set<string>>): string {
  const current = readMetadata();
  const meta = emptyMetadata();
  meta.baseline = current.baseline;
  if (characters !== null) meta.appliedCharacters = fingerprint(characters);
  for (const name of COLLECTIONS) {
    for (const item of items[name]) meta.records[name][item.id] = { hash: fingerprint(item.value), updatedAt: times[name][item.id] ?? initialTime(item, meta.baseline) };
    Object.assign(meta.tombstones[name], tombstones[name], current.tombstones[name]);
    for (const id of skipped[name]) {
      delete meta.records[name][id];
      delete meta.tombstones[name][id];
      if (current.records[name][id]) meta.records[name][id] = current.records[name][id];
      if (current.tombstones[name][id] !== undefined) meta.tombstones[name][id] = current.tombstones[name][id];
    }
  }
  meta.origin = 'apply';
  return JSON.stringify(meta);
}

export function subscribeVaultChanges(listener: () => void): () => void {
  if (typeof window !== 'undefined' && listeningWindow !== window) {
    listeningWindow = window;
    window.addEventListener('storage', (event) => {
      if (event.key === TRANSCRIPT_EVENT_KEY) { emit(); return; }
      if (event.key !== KEY || !event.newValue) return;
      try { if (JSON.parse(event.newValue).origin === 'local') emit(); } catch { /* ignore malformed metadata */ }
    });
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function signalTranscriptPersisted(): void {
  try { localStorage.setItem(TRANSCRIPT_EVENT_KEY, `${Date.now()}:${Math.random()}`); } catch { /* storage may be unavailable */ }
}

export function characterItems(characters: Array<{ id: string; createdAt: string; updatedAt: string; avatar: unknown; sheet: unknown; worldId?: string }>): Item[] {
  return characters.map(({ id, createdAt, updatedAt, avatar, sheet, worldId }) => ({
    id, value: { id, createdAt, avatar, sheet, worldId }, time: Date.parse(updatedAt) || 0,
  }));
}

export function keyedItems<T>(values: T[], id: (value: T) => string, time: (value: T) => number = () => 0): Item[] {
  return values.map((value) => ({ id: id(value), value, time: time(value) }));
}

export function evaluationId(owner: string, id: string): string { return JSON.stringify([owner, id]); }

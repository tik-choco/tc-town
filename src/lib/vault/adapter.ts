import type { Avatar, Character, CharacterSheet } from '../../types';
import { DEFAULT_LLM_PROFILE_ID } from '../../types';
import { listCharacters } from '../characterStorage';
import { listWorlds, type WorldSetting } from '../worlds';
import { getCatalogProfile, listPublished } from '../catalogStore';
import type { CatalogProfile, PublishState } from '../catalogTypes';
import { readSessionsForVault, prepareSessionsForVault, type ConversationSession, type TranscriptEntry } from '../conversation';
import { loadAllEvaluations, type EvaluationRecord } from '../evaluation';
import { loadAllCharacterEvaluations, type CharacterEvaluationRecord } from '../characterEvaluation';
import { getBlob, putBlob } from '../idbBlobStore';
import { applyVaultVrmModels, getVrmBytes, getVrmBytesForAvatar, listVrmModels, notifyVrmModelsChanged, restoreVaultVrmModel, type VrmModelInfo } from '../../vrm/library';
import {
  COLLECTIONS, characterItems, evaluationId, keyedItems, reconcile, prepareMetadata, initializeMetadata, readMetadata, validTime,
  subscribeVaultChanges, withVaultRefresh, type Collection, type Item, type Tombstones,
} from './changeTracker';
import { writeStorage } from './storageTransaction';
import { decodeInline, encodeInline, inlineReferences, overlayPending, pendingText, PENDING_TEXT_KEY, summarizeVisible } from './inlineParts';
import type { VaultAdapter } from './types';
import { PENDING_MODELS_KEY, pendingVrmModels, savePendingVrmModels, type VaultVrmModel } from './vrmModels';

type VaultAvatar =
  | { kind: 'image'; blobKey: string; mime: string; part: string | null; size: number }
  | { kind: 'vrm'; blobKey: string; checksum: string; fileName: string; part: string | null; size: number };
export type VaultCharacter = {
  id: string; createdAt: string; updatedAt: string; sheet: CharacterSheet;
  avatar: VaultAvatar | null; worldId?: string;
};
type Values = {
  characters: VaultCharacter;
  worlds: WorldSetting;
  conversations: ConversationSession;
  published: PublishState;
  profile: CatalogProfile;
  evaluations: EvaluationRecord;
  characterEvaluations: CharacterEvaluationRecord;
  vrmModels: VaultVrmModel;
};
export type VaultRecord<T> = { id: string; updatedAt: number; value: T };
export type VaultState = {
  v: 1;
  records: { [K in Collection]: VaultRecord<Values[K]>[] };
  tombstones: Tombstones;
};

const PART_KEY = 'tc-town:vault-part-sizes-v1';
const PART_RE = /^f:[0-9a-f]{64}$/;
const MAX_PART = 32 * 1024 * 1024 - 64 * 1024;
const MAX_STATE = 24 * 1024 * 1024;
const MAX_RECORDS = 100_000;
const MAX_STRING = 2 * 1024 * 1024;

function groups<T>(): Record<Collection, T[]> {
  return Object.fromEntries(COLLECTIONS.map((name) => [name, []])) as unknown as Record<Collection, T[]>;
}

const SOURCE_KEYS = ['tc-town:characters', 'tc-town:worlds', 'tc-town:conversations', 'tc-town:catalog-published-v1', 'tc-town:catalog-profile-v1', 'tc-town:evaluations', 'tc-town:character-evaluations', 'tc-town:vault-record-meta-v1', PENDING_MODELS_KEY, PENDING_TEXT_KEY];
function sourceVersions(): string {
  return JSON.stringify(SOURCE_KEYS.map((key) => localStorage.getItem(key)));
}

function sorted<T extends { id: string }>(items: T[]): T[] {
  return items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

async function digest(bytes: Uint8Array): Promise<string> {
  const input = bytes.slice().buffer as ArrayBuffer;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return `f:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function partSizes(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PART_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([id, size]) => PART_RE.test(id) && Number.isSafeInteger(size) && (size as number) >= 0));
  } catch { return {}; }
}

function savePartSizes(sizes: Record<string, number>): void {
  localStorage.setItem(PART_KEY, JSON.stringify(sizes));
}

async function sharedAvatar(avatar: Avatar | null, sizes: Record<string, number>): Promise<VaultAvatar | null> {
  if (!avatar) return null;
  let bytes: Uint8Array | undefined;
  if (avatar.kind === 'image') {
    const blob = await getBlob(avatar.blobKey);
    if (blob) bytes = new Uint8Array(await blob.arrayBuffer());
  } else {
    const cached = await getBlob(avatar.blobKey);
    bytes = cached ? new Uint8Array(await cached.arrayBuffer()) : await getVrmBytesForAvatar(avatar.blobKey, avatar.checksum);
  }
  const part = bytes ? await digest(bytes) : PART_RE.test(avatar.blobKey) && Object.hasOwn(sizes, avatar.blobKey) ? avatar.blobKey : null;
  if (bytes && PART_RE.test(avatar.blobKey) && part !== avatar.blobKey) throw new Error('Corrupt avatar part');
  const size = bytes?.byteLength ?? (part ? sizes[part] : 0);
  if (part && bytes) {
    sizes[part] = size;
    if (size <= MAX_PART) {
      const cached = await getBlob(part);
      if (!cached || avatar.blobKey !== part && await digest(new Uint8Array(await cached.arrayBuffer())) !== part) {
        await putBlob(part, new Blob([bytes.slice().buffer as ArrayBuffer], { type: avatar.kind === 'image' ? avatar.mime : 'model/gltf-binary' }));
      }
    }
  }
  if (avatar.kind === 'image') return { kind: 'image', blobKey: part ?? avatar.blobKey, mime: avatar.mime, part, size };
  return { kind: 'vrm', blobKey: part ?? avatar.blobKey, checksum: part ? part.slice(2) : avatar.checksum, fileName: avatar.fileName, part, size };
}

function evaluationItems<T extends { id: string; evaluatedAt: number }>(all: Record<string, T[]>): Item[] {
  return Object.entries(all).flatMap(([owner, entries]) => entries.map((value) => ({ id: evaluationId(owner, value.id), value, time: value.evaluatedAt })));
}

async function collect(): Promise<{ items: Record<Collection, Item[]>; characters: VaultCharacter[]; models: VrmModelInfo[] }> {
  const characters = listCharacters();
  const worlds = listWorlds();
  const sessions = await readSessionsForVault();
  const published = listPublished();
  const profile = getCatalogProfile();
  const sizes = partSizes();
  const models = await listVrmModels();
  const sharedModels: VaultVrmModel[] = [];
  for (const model of models) {
    const bytes = await getVrmBytes(model.id);
    const part = bytes ? await digest(bytes) : `f:${model.checksum}`;
    if (!PART_RE.test(part)) throw new Error('Invalid VRM checksum');
    const size = bytes?.byteLength ?? model.size;
    sizes[part] = size;
    if (bytes && size <= MAX_PART) {
      const cached = await getBlob(part);
      if (!cached || await digest(new Uint8Array(await cached.arrayBuffer())) !== part) {
        await putBlob(part, new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'model/gltf-binary' }));
      }
    }
    sharedModels.push({ id: model.id, name: model.name, checksum: part.slice(2), size, createdAt: model.createdAt, part });
  }
  const modelIds = new Set(models.map((model) => model.id));
  const pending = pendingVrmModels().filter((model) => !modelIds.has(model.id));
  for (const model of pending) sizes[model.part] = model.size;
  sharedModels.push(...pending);
  const shared: VaultCharacter[] = [];
  for (const character of characters) {
    const { id, createdAt, updatedAt, sheet, worldId } = character;
    const avatar = await sharedAvatar(character.avatar, sizes);
    shared.push({ id, createdAt, updatedAt, sheet: { ...sheet }, avatar, ...(worldId === undefined ? {} : { worldId }) });
  }
  savePartSizes(sizes);
  return {
    characters: shared,
    models,
    items: {
      characters: characterItems(characters),
      worlds: keyedItems(worlds, (item) => item.id, (item) => Date.parse(item.updatedAt) || 0),
      conversations: keyedItems(sessions, (item) => item.id, (item) => item.transcript.reduce((latest, entry) => Math.max(latest, entry.timestamp), item.updatedAt)),
      published: keyedItems(published, (item) => item.characterId, (item) => item.updatedAt),
      profile: localStorage.getItem('tc-town:catalog-profile-v1') === null ? [] : [{ id: 'profile', value: profile }],
      evaluations: evaluationItems(loadAllEvaluations()),
      characterEvaluations: evaluationItems(loadAllCharacterEvaluations()),
      vrmModels: keyedItems(sharedModels, (item) => item.id, (item) => Math.max(Date.parse(models.find((model) => model.id === item.id)?.updatedAt ?? '') || 0, Date.parse(item.createdAt) || 0)),
    },
  };
}

async function buildSnapshot(): Promise<{ state: VaultState; models: VrmModelInfo[] }> {
  initializeMetadata();
  let collected: Awaited<ReturnType<typeof collect>> | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = sourceVersions();
    const candidate = await collect();
    const currentModels = await listVrmModels();
    if (sourceVersions() === before && JSON.stringify(currentModels) === JSON.stringify(candidate.models)) { collected = candidate; break; }
  }
  if (!collected) throw new Error('Data changed during snapshot');
  const { items, characters } = collected;
  const meta = reconcile(items);
  const records = groups<VaultRecord<unknown>>();
  for (const name of COLLECTIONS) {
    const values = name === 'characters' ? characters.map((value) => ({ id: value.id, value: { ...value, updatedAt: new Date(meta.records.characters[value.id].updatedAt).toISOString() } })) : items[name];
    records[name] = sorted(values.map(({ id, value }) => ({ id, updatedAt: meta.records[name][id].updatedAt, value })));
  }
  const pending = pendingText();
  const sizes = partSizes();
  for (const name of COLLECTIONS) for (const record of records[name]) {
    const previous = pending[JSON.stringify([name, record.id])];
    const value = previous ? overlayPending(record.value, previous.visible, previous.encoded) : record.value;
    record.value = await encodeInline(value, digest, sizes);
  }
  savePartSizes(sizes);
  return { state: parse(JSON.parse(JSON.stringify({ v: 1, records, tombstones: meta.tombstones }))), models: collected.models };
}


function fail(): never { throw new Error('Invalid tc-town vault state'); }
function object(value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return fail();
  const o = value as Record<string, unknown>;
  if (keys.some((key) => !Object.hasOwn(o, key)) || Object.keys(o).some((key) => !keys.includes(key) && !optional.includes(key))) return fail();
  return o;
}
function string(value: unknown, nonempty = false): asserts value is string {
  if (typeof value !== 'string' || value.length > MAX_STRING || (nonempty && !value.length)) fail();
}
function id(value: unknown): asserts value is string {
  string(value, true);
  if (value.length > 512 || value === '__proto__' || value === 'prototype' || value === 'constructor') fail();
}
function time(value: unknown): asserts value is number {
  if (!validTime(value)) fail();
}
function date(value: unknown): void {
  string(value); time(Date.parse(value));
}
function size(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 2_147_483_647) fail();
}
function number(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail();
}
function array(value: unknown): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > MAX_RECORDS) fail();
}
function strings(value: unknown): void { array(value); for (const item of value) string(item); }
function scores(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 1000) fail();
  for (const [key, score] of entries) { id(key); number(score); }
}

function validateValue(name: Collection, value: unknown, key: string): void {
  if (name === 'characters') {
    const c = object(value, ['id', 'createdAt', 'updatedAt', 'sheet', 'avatar'], ['worldId']);
    id(c.id); if (c.id !== key) fail(); date(c.createdAt); date(c.updatedAt);
    if (c.worldId !== undefined) id(c.worldId);
    const sheet = object(c.sheet, ['name', 'summary', 'persona', 'speechStyle', 'likes', 'relationships', 'notes']);
    for (const field of Object.values(sheet)) string(field);
    if (c.avatar !== null) {
      const a = c.avatar as Record<string, unknown>;
      if (!a || typeof a !== 'object') fail();
      const avatar = a.kind === 'image'
        ? object(a, ['kind', 'blobKey', 'mime', 'part', 'size'])
        : a.kind === 'vrm' ? object(a, ['kind', 'blobKey', 'checksum', 'fileName', 'part', 'size']) : fail();
      string(avatar.blobKey, true); size(avatar.size);
      if ((avatar.size as number) > 2_147_483_647) fail();
      if (avatar.part !== null && (typeof avatar.part !== 'string' || !PART_RE.test(avatar.part) || avatar.blobKey !== avatar.part)) fail();
      if (avatar.part === null && avatar.size !== 0) fail();
      if (avatar.kind === 'image') string(avatar.mime);
      else { string(avatar.checksum); string(avatar.fileName); if (avatar.part && avatar.checksum !== (avatar.part as string).slice(2)) fail(); }
    }
  } else if (name === 'worlds') {
    const w = object(value, ['id', 'name', 'description', 'createdAt', 'updatedAt']);
    id(w.id); if (w.id !== key) fail(); string(w.name); string(w.description); date(w.createdAt); date(w.updatedAt);
  } else if (name === 'conversations') {
    const s = object(value, ['id', 'title', 'participantIds', 'transcript', 'createdAt', 'updatedAt']);
    id(s.id); if (s.id !== key) fail(); string(s.title); strings(s.participantIds); time(s.createdAt); time(s.updatedAt); array(s.transcript);
    const ids = new Set<string>();
    for (const entry of s.transcript) {
      const e = object(entry, ['id', 'speakerId', 'text', 'timestamp'], ['latencyMs']);
      id(e.id); if (ids.has(e.id)) fail(); ids.add(e.id); string(e.speakerId); string(e.text); time(e.timestamp);
      if (e.latencyMs !== undefined) number(e.latencyMs);
    }
  } else if (name === 'published') {
    const p = object(value, ['characterId', 'visibility', 'cid', 'publishedAt', 'updatedAt'], ['vrmCid', 'vrmWithheld']);
    id(p.characterId); if (p.characterId !== key || p.visibility !== 'public' && p.visibility !== 'unlisted') fail();
    string(p.cid, true); if (p.vrmCid !== undefined) string(p.vrmCid); time(p.publishedAt); time(p.updatedAt);
    if (p.vrmWithheld !== undefined && p.vrmWithheld !== true) fail();
  } else if (name === 'profile') {
    const p = object(value, ['displayName']); if (key !== 'profile') fail(); string(p.displayName);
  } else if (name === 'vrmModels') {
    const model = object(value, ['id', 'name', 'checksum', 'size', 'createdAt', 'part']);
    id(model.id); if (model.id !== key) fail(); string(model.name); date(model.createdAt); size(model.size);
    if ((model.size as number) > 2_147_483_647 || typeof model.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(model.checksum) || model.part !== `f:${model.checksum}`) fail();
  } else {
    const isCharacter = name === 'characterEvaluations';
    const e = object(value, isCharacter
      ? ['id', 'characterId', 'evaluatedAt', 'scores', 'fillRate', 'overallScore', 'notes', 'suggestions']
      : ['id', 'sessionId', 'evaluatedAt', 'scores', 'notes', 'averageLatencySeconds']);
    id(e.id); const owner = isCharacter ? e.characterId : e.sessionId; id(owner);
    if (evaluationId(owner, e.id) !== key) fail(); time(e.evaluatedAt); scores(e.scores); string(e.notes);
    if (isCharacter) { number(e.fillRate); number(e.overallScore); strings(e.suggestions); }
    else if (e.averageLatencySeconds !== null) number(e.averageLatencySeconds);
  }
}

function parse(input: unknown): VaultState {
  let json: string;
  try { json = JSON.stringify(input); } catch { return fail(); }
  if (!json || new TextEncoder().encode(json).byteLength > MAX_STATE) fail();
  const checkJson = (value: unknown, depth: number): void => {
    if (depth > 30) fail();
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') { number(value); return; }
    if (Array.isArray(value)) { for (const item of value) checkJson(item, depth + 1); return; }
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail();
    for (const item of Object.values(value as Record<string, unknown>)) checkJson(item, depth + 1);
  };
  checkJson(input, 0);
  const value: unknown = JSON.parse(json);
  const root = object(value, ['v', 'records', 'tombstones']);
  if (root.v !== 1) fail();
  const records = object(root.records, [...COLLECTIONS]);
  const tombstones = object(root.tombstones, [...COLLECTIONS]);
  let count = 0;
  const partLengths = new Map<string, number>();
  for (const name of COLLECTIONS) {
    const entries = records[name]; array(entries); count += entries.length;
    let previous: string | null = null;
    const ids = new Set<string>();
    for (const entry of entries) {
      const record = object(entry, ['id', 'updatedAt', 'value']);
      id(record.id); time(record.updatedAt);
      if (previous !== null && previous >= record.id) fail();
      previous = record.id;
      ids.add(record.id);
      validateValue(name, record.value, record.id);
      if (name === 'characters') {
        const avatar = (record.value as VaultCharacter).avatar;
        if (avatar?.part) {
          const old = partLengths.get(avatar.part);
          if (old !== undefined && old !== avatar.size) fail();
          partLengths.set(avatar.part, avatar.size);
        }
      }
      if (name === 'vrmModels') {
        const model = record.value as VaultVrmModel;
        const old = partLengths.get(model.part);
        if (old !== undefined && old !== model.size) fail();
        partLengths.set(model.part, model.size);
      }
    }
    const deleted = tombstones[name];
    if (!deleted || typeof deleted !== 'object' || Array.isArray(deleted)) fail();
    for (const [key, at] of Object.entries(deleted)) {
      id(key); time(at); count++;
      if (ids.has(key)) fail();
    }
  }
  for (const ref of inlineReferences(records)) {
    size(ref.size);
    const old = partLengths.get(ref.id);
    if (old !== undefined && old !== ref.size) fail();
    partLengths.set(ref.id, ref.size);
  }
  if (count > MAX_RECORDS) fail();
  return value as VaultState;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

function mergeConversation(a: VaultRecord<ConversationSession>, b: VaultRecord<ConversationSession>): VaultRecord<ConversationSession> {
  const winner = a.updatedAt > b.updatedAt || a.updatedAt === b.updatedAt && stable(a.value) >= stable(b.value) ? a : b;
  const entries = new Map<string, TranscriptEntry>();
  for (const item of [...a.value.transcript, ...b.value.transcript]) {
    const old = entries.get(item.id);
    if (!old || item.timestamp > old.timestamp || item.timestamp === old.timestamp && stable(item) > stable(old)) entries.set(item.id, item);
  }
  const edges = new Map<string, Set<string>>();
  const indegree = new Map<string, number>();
  for (const id of entries.keys()) { edges.set(id, new Set()); indegree.set(id, 0); }
  for (const transcript of [a.value.transcript, b.value.transcript]) {
    for (let index = 1; index < transcript.length; index++) {
      const from = transcript[index - 1].id;
      const to = transcript[index].id;
      const outgoing = edges.get(from)!;
      if (!outgoing.has(to)) { outgoing.add(to); indegree.set(to, indegree.get(to)! + 1); }
    }
  }
  const compare = (left: string, right: string) => entries.get(left)!.timestamp - entries.get(right)!.timestamp || (left < right ? -1 : left > right ? 1 : 0);
  const all = [...entries.keys()].sort(compare);
  const ready = all.filter((id) => indegree.get(id) === 0);
  const visited = new Set<string>();
  const transcript: TranscriptEntry[] = [];
  let fallback = 0;
  while (visited.size < entries.size) {
    while (ready.length && visited.has(ready[0])) ready.shift();
    while (fallback < all.length && visited.has(all[fallback])) fallback++;
    const id = ready.shift() ?? all[fallback];
    visited.add(id);
    transcript.push(entries.get(id)!);
    for (const next of edges.get(id)!) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0 && !visited.has(next)) { ready.push(next); ready.sort(compare); }
    }
  }
  return { ...winner, value: { ...winner.value, transcript } };
}

function merge(local: VaultState, remote: VaultState): VaultState {
  const partLengths = new Map<string, number>();
  for (const state of [local, remote]) {
    const parts = [
      ...state.records.characters.flatMap(({ value }) => value.avatar?.part ? [{ id: value.avatar.part, size: value.avatar.size }] : []),
      ...state.records.vrmModels.map(({ value }) => ({ id: value.part, size: value.size })),
      ...inlineReferences(state.records),
    ];
    for (const part of parts) {
      const old = partLengths.get(part.id);
      if (old !== undefined && old !== part.size) throw new Error('Inconsistent part size');
      partLengths.set(part.id, part.size);
    }
  }
  const records = groups<VaultRecord<unknown>>();
  const tombstones = Object.fromEntries(COLLECTIONS.map((name) => [name, Object.create(null)])) as Tombstones;
  for (const name of COLLECTIONS) {
    const candidates = new Map<string, VaultRecord<unknown>>();
    for (const record of [...local.records[name], ...remote.records[name]]) {
      const old = candidates.get(record.id);
      if (old && name === 'conversations') candidates.set(record.id, mergeConversation(old as VaultRecord<ConversationSession>, record as VaultRecord<ConversationSession>));
      else if (!old || record.updatedAt > old.updatedAt || record.updatedAt === old.updatedAt && stable(record.value) > stable(old.value)) candidates.set(record.id, record);
    }
    for (const [key, at] of [...Object.entries(local.tombstones[name]), ...Object.entries(remote.tombstones[name])]) {
      tombstones[name][key] = Math.max(tombstones[name][key] ?? 0, at);
    }
    for (const [key, record] of candidates) {
      const deletedAt = tombstones[name][key];
      if (deletedAt !== undefined && deletedAt >= record.updatedAt) continue;
      delete tombstones[name][key];
      records[name].push(record);
    }
    sorted(records[name]);
  }
  return { v: 1, records, tombstones } as VaultState;
}

function refresh(keys: string[]): void {
  if (typeof window === 'undefined') return;
  withVaultRefresh(() => {
    for (const key of keys) window.dispatchEvent(new StorageEvent('storage', { key }));
  });
}

const COLLECTION_KEYS: Partial<Record<Collection, string>> = {
  characters: 'tc-town:characters', worlds: 'tc-town:worlds', conversations: 'tc-town:conversations',
  published: 'tc-town:catalog-published-v1', profile: 'tc-town:catalog-profile-v1',
  evaluations: 'tc-town:evaluations', characterEvaluations: 'tc-town:character-evaluations',
};

function rawItems(name: Collection, raw: string | null): Map<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw ?? 'null'); } catch { return new Map(); }
  if (!value || typeof value !== 'object') return new Map();
  if (name === 'profile') return new Map(Array.isArray(value) ? [] : [['profile', value]]);
  const entries = (list: unknown): Record<string, unknown>[] => Array.isArray(list)
    ? list.filter((entry) => entry && typeof entry === 'object' && typeof entry[name === 'published' ? 'characterId' : 'id'] === 'string') : [];
  if (name === 'evaluations' || name === 'characterEvaluations') return new Map(Object.entries(value).flatMap(([owner, list]) => entries(list).map((entry) => [evaluationId(owner, entry.id as string), entry] as const)));
  return new Map(entries(value).map((entry) => [entry[name === 'published' ? 'characterId' : 'id'] as string, entry]));
}

function rawValue(name: Collection, values: Map<string, unknown>): string | null {
  if (name === 'profile') return values.has('profile') ? JSON.stringify(values.get('profile')) : null;
  if (name === 'evaluations' || name === 'characterEvaluations') {
    const groups: Record<string, unknown[]> = Object.create(null);
    for (const [id, value] of values) (groups[JSON.parse(id)[0]] ??= []).push(value);
    return JSON.stringify(groups);
  }
  return JSON.stringify([...values.values()]);
}

async function apply(input: VaultState, observed?: VaultState): Promise<void> {
  const incoming = parse(input);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('tc-town:before-restore'));
  const local = await buildSnapshot();
  const next = parse(merge(local.state, incoming));
  // An edit after the caller's snapshot belongs to the next merge, even if a remote clock is ahead.
  for (const name of COLLECTIONS) {
    const before = new Map(observed?.records[name].map((record) => [record.id, record]));
    const current = new Map<string, VaultRecord<unknown>>(local.state.records[name].map((record) => [record.id, record]));
    const changed = new Set<string>();
    if (observed) for (const id of new Set([...before.keys(), ...current.keys()])) if (stable(before.get(id)) !== stable(current.get(id))) changed.add(id);
    for (const id of Object.keys(local.state.tombstones[name])) changed.add(id);
    const records = new Map<string, VaultRecord<unknown>>(next.records[name].map((record) => [record.id, record]));
    for (const id of changed) {
      records.delete(id);
      if (current.has(id)) records.set(id, current.get(id)!);
      if (local.state.tombstones[name][id] !== undefined) next.tombstones[name][id] = local.state.tombstones[name][id];
      else delete next.tombstones[name][id];
    }
    (next.records[name] as VaultRecord<unknown>[]) = sorted([...records.values()]);
  }
  const before = new Map(Object.values(COLLECTION_KEYS).map((key) => [key, localStorage.getItem(key)]));
  const beforeMeta = readMetadata();
  const current = new Map(listCharacters().map((character) => [character.id, character]));
  const sizes = partSizes();
  const pending: ReturnType<typeof pendingText> = {};
  const visible = JSON.parse(JSON.stringify(next)) as VaultState;
  for (const name of COLLECTIONS) for (const record of visible.records[name] as VaultRecord<unknown>[]) {
    const encoded = record.value;
    let missing = false;
    record.value = await decodeInline(encoded, readPart, () => { missing = true; });
    if (missing) pending[JSON.stringify([name, record.id])] = { encoded, visible: summarizeVisible(record.value) };
  }
  const characters: Character[] = visible.records.characters.map(({ value }) => {
    const previous = current.get(value.id);
    const avatar: Avatar | null = value.avatar?.kind === 'image'
      ? { kind: 'image', blobKey: value.avatar.blobKey, mime: value.avatar.mime }
      : value.avatar?.kind === 'vrm' ? { kind: 'vrm', blobKey: value.avatar.blobKey, checksum: value.avatar.checksum, fileName: value.avatar.fileName } : null;
    return { ...previous, ...value, worldId: value.worldId, avatar, llmProfileId: previous?.llmProfileId ?? DEFAULT_LLM_PROFILE_ID, llmMigrationV2: true };
  });
  for (const { value } of next.records.characters) if (value.avatar?.part) sizes[value.avatar.part] = value.avatar.size;
  for (const { value } of next.records.vrmModels) sizes[value.part] = value.size;
  for (const ref of inlineReferences(next.records)) sizes[ref.id] = ref.size;
  const sessions = await prepareSessionsForVault(visible.records.conversations.map((record) => record.value));
  const models = await Promise.all(visible.records.vrmModels.map(async ({ value }) => {
    const bytes = await readPart(value.part);
    if (bytes && bytes.byteLength !== value.size) throw new Error('Inconsistent part size');
    return { model: value, bytes };
  }));
  const items = Object.fromEntries(COLLECTIONS.map((name) => [name, visible.records[name].map(({ id, value }) => ({ id, value }))])) as Record<Collection, Item[]>;
  items.characters = characterItems(characters);
  const times = Object.fromEntries(COLLECTIONS.map((name) => [name, Object.fromEntries(next.records[name].map(({ id, updatedAt }) => [id, updatedAt]))])) as Record<Collection, Record<string, number>>;
  const prepared = new Map<string, string | null>();
  for (const name of COLLECTIONS) {
    const key = COLLECTION_KEYS[name];
    if (key) prepared.set(key, rawValue(name, new Map(items[name].map(({ id, value }) => [id, value]))));
  }
  prepared.set('tc-town:characters', JSON.stringify(characters));
  prepared.set('tc-town:conversations', sessions);
  await applyVaultVrmModels(local.models, models, (missing, skippedModels) => {
    const currentMeta = readMetadata();
    const skipped = Object.fromEntries(COLLECTIONS.map((name) => [name, new Set<string>()])) as Record<Collection, Set<string>>;
    for (const id of skippedModels) skipped.vrmModels.add(id);
    // Re-read and write in this synchronous transaction callback. Preserve changed records individually.
    for (const name of COLLECTIONS) {
      const key = COLLECTION_KEYS[name];
      if (!key) continue;
      const old = rawItems(name, before.get(key) ?? null);
      const live = rawItems(name, localStorage.getItem(key));
      const wanted = rawItems(name, prepared.get(key) ?? null);
      for (const id of new Set([...old.keys(), ...live.keys(), ...Object.keys(currentMeta.tombstones[name])])) {
        if (stable(old.get(id)) === stable(live.get(id)) && stable(beforeMeta.records[name][id]) === stable(currentMeta.records[name][id]) && currentMeta.tombstones[name][id] === undefined) continue;
        skipped[name].add(id);
        wanted.delete(id);
        if (live.has(id)) wanted.set(id, live.get(id));
        const pendingId = JSON.stringify([name, id]);
        delete pending[pendingId];
        const existingPending = pendingText()[pendingId];
        if (existingPending) pending[pendingId] = existingPending;
      }
      prepared.set(key, rawValue(name, wanted));
    }
    prepared.set(PART_KEY, JSON.stringify(sizes));
    prepared.set(PENDING_MODELS_KEY, JSON.stringify(next.records.vrmModels.map(({ value }) => value).filter((model) => missing.includes(model.id))));
    prepared.set(PENDING_TEXT_KEY, JSON.stringify(pending));
    prepared.set('tc-town:vault-record-meta-v1', prepareMetadata(items, times, next.tombstones, prepared.get('tc-town:characters')!, skipped));
    const writes = [...prepared];
    // Keep space-releasing writes late so rollback can usually fit the originals.
    writes.sort(([a, av], [b, bv]) => Number((av?.length ?? 0) < (localStorage.getItem(a)?.length ?? 0)) - Number((bv?.length ?? 0) < (localStorage.getItem(b)?.length ?? 0)));
    return writeStorage(writes);
  });
  refresh(Object.values(COLLECTION_KEYS));
  notifyVrmModelsChanged();
}

async function readPart(part: string): Promise<Uint8Array | null> {
  if (!PART_RE.test(part)) throw new Error('Invalid part id');
  const blob = await getBlob(part);
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return await digest(bytes) === part ? bytes : null;
}

export function createVaultAdapter(): VaultAdapter<VaultState> {
  let observed: { storage: Storage; state: VaultState } | undefined;
  return {
    app: 'tc-town', schema: 'tc-town/vault/1', parse, merge,
    async snapshot() {
      const state = (await buildSnapshot()).state;
      observed = { storage: localStorage, state: JSON.parse(JSON.stringify(state)) };
      return state;
    },
    async apply(state) {
      await apply(state, observed?.storage === localStorage ? observed.state : undefined);
      observed = undefined;
    },
    subscribe: subscribeVaultChanges,
    parts: {
      maxBytes: MAX_PART,
      list(state) {
        const found = new Map<string, number>();
        for (const { value } of state.records.characters) if (value.avatar?.part) found.set(value.avatar.part, value.avatar.size);
        for (const { value } of state.records.vrmModels) found.set(value.part, value.size);
        for (const ref of inlineReferences(state.records)) found.set(ref.id, ref.size);
        return Array.from(found, ([id, size]) => ({ id, size })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      },
      read: readPart,
      async has(part) { return await readPart(part) !== null; },
      async write(part, bytes) {
        const expectedSize = partSizes()[part];
        if (!PART_RE.test(part) || !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PART || expectedSize !== undefined && bytes.byteLength !== expectedSize || await digest(bytes) !== part) throw new Error('Invalid part');
        const characters = listCharacters();
        const image = characters.find((character) => character.avatar?.kind === 'image' && character.avatar.blobKey === part)?.avatar;
        await putBlob(part, new Blob([bytes.slice().buffer as ArrayBuffer], { type: image?.kind === 'image' ? image.mime : 'model/gltf-binary' }));
        const pending = pendingVrmModels().filter((model) => model.part === part);
        for (const model of pending) await restoreVaultVrmModel(model, bytes);
        if (pending.length) {
          const restored = new Set(pending.map((model) => model.id));
          savePendingVrmModels(pendingVrmModels().filter((model) => !restored.has(model.id) || model.part !== part));
          notifyVrmModelsChanged();
        }
        if (Object.keys(pendingText()).length) await apply((await buildSnapshot()).state);
        refresh(['tc-town:characters']);
      },
    },
  };
}

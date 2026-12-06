import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kv = vi.hoisted(() => new Map<string, Uint8Array>());
const writeControl = vi.hoisted(() => ({ next: null as null | { start: () => void; wait: Promise<void> } }));
const upload = vi.hoisted(() => vi.fn(async () => 'bafy-test'));
vi.mock('../mistClient', () => ({
  NODE_ID_STORAGE_KEY: 'test-node',
  subscribeEvent: () => () => {},
  storage_add: upload,
  getNode: async () => ({}),
  storage_kv_get: async (key: string) => kv.get(key),
  storage_kv_set: async (key: string, value: Uint8Array) => {
    const gate = writeControl.next;
    if (gate) { writeControl.next = null; gate.start(); await gate.wait; }
    kv.set(key, value.slice());
  },
  storage_kv_delete: async (key: string) => { kv.delete(key); },
}));

import { createVaultAdapter, type VaultState } from './adapter';
import { createCharacter, deleteCharacter, listCharacters, saveCharacter, subscribeCharacters } from '../characterStorage';
import { createWorld, deleteWorld, listWorlds, saveWorld } from '../worlds';
import { createSession, deleteSession, getSession, renameSession, saveSession } from '../conversation';
import { getCatalogProfile, listPublished, setCatalogProfile, upsertPublishState, removePublishState } from '../catalogStore';
import { deleteEvaluationsForSession } from '../evaluation';
import { deleteBlob, getBlob, putBlob } from '../idbBlobStore';
import { deleteVrmModel, getVrmBytesForAvatar, importVrmFile, listVrmModels } from '../../vrm/library';
import { isVaultRefresh, TRANSCRIPT_EVENT_KEY } from './changeTracker';

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(String(key), String(value)); }
}

class TestStorageEvent extends Event {
  key: string | null;
  newValue: string | null;
  constructor(type: string, options: { key?: string | null; newValue?: string | null } = {}) {
    super(type); this.key = options.key ?? null; this.newValue = options.newValue ?? null;
  }
}

const adapter = createVaultAdapter();
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const take = async () => await adapter.snapshot();
function pauseNextWrite() {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  writeControl.next = { start: markStarted, wait };
  return { started, release };
}

beforeEach(async () => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('StorageEvent', TestStorageEvent);
  kv.clear();
  writeControl.next = null;
  upload.mockClear();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('tc-vrm-viewer');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
});

describe('tc-town vault adapter', () => {
  it('round-trips the real stores and preserves device-specific model settings', async () => {
    const character = createCharacter('Nora');
    character.sheet.persona = 'A patient guide';
    character.llmProfileId = 'local-model';
    character.voiceName = 'local-voice';
    saveCharacter(character);
    const world = createWorld('Harbor');
    world.description = 'A small port';
    saveWorld(world);
    const session = createSession('Visit', [character.id]);
    session.transcript.push({ id: 'message-1', speakerId: 'user', text: 'Hello', timestamp: 10 });
    session.updatedAt = Date.now();
    saveSession(session);
    setCatalogProfile({ displayName: 'Author' });
    upsertPublishState({ characterId: character.id, visibility: 'unlisted', cid: 'cid-1', vrmWithheld: true, publishedAt: 10, updatedAt: 11 });
    localStorage.setItem('tc-town:evaluations', JSON.stringify({ [session.id]: [{ id: 'e1', sessionId: session.id, evaluatedAt: 15, scores: { clarity: 4 }, notes: 'good', averageLatencySeconds: null }] }));
    localStorage.setItem('tc-town:character-evaluations', JSON.stringify({ [character.id]: [{ id: 'e2', characterId: character.id, evaluatedAt: 16, scores: { detail: 3 }, fillRate: 50, overallScore: 60, notes: 'ok', suggestions: ['more'] }] }));
    localStorage.setItem('tc-shared-llm-config-v1', JSON.stringify({ apiKey: 'never-export-this-key' }));
    localStorage.setItem('tc-vault:settings-v1', JSON.stringify({ code: 'never-export-this-code' }));
    localStorage.setItem('tc-town:settings', JSON.stringify({ theme: 'local-theme' }));
    const state = await take();
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain('never-export-this-key');
    expect(serialized).not.toContain('never-export-this-code');
    expect(serialized).not.toContain('local-model');
    expect(serialized).not.toContain('local-voice');
    expect(serialized).not.toContain('local-theme');
    expect(state.records.evaluations).toHaveLength(1);
    expect(state.records.characterEvaluations).toHaveLength(1);
    const parsed = adapter.parse(clone(state));
    // The incoming edit is newer than the destination's legacy initialization baseline.
    parsed.records.characters[0].updatedAt = Date.now() + 1000;
    parsed.records.characters[0].value.updatedAt = new Date(parsed.records.characters[0].updatedAt).toISOString();

    const destination = new MemoryStorage();
    vi.stubGlobal('localStorage', destination);
    kv.clear();
    destination.setItem('tc-town:characters', JSON.stringify([{ ...character, sheet: { ...character.sheet, persona: 'Old' }, llmProfileId: 'destination-model', voiceName: 'destination-voice' }]));
    const changes = vi.fn();
    const unsubscribe = adapter.subscribe(changes);
    let refreshed = 0;
    const uncharacters = subscribeCharacters(() => { refreshed++; });
    await adapter.apply(parsed);
    expect(changes).not.toHaveBeenCalled();
    expect(refreshed).toBeGreaterThan(0);
    expect(listCharacters()[0].sheet.persona).toBe('A patient guide');
    expect(listCharacters()[0].llmProfileId).toBe('destination-model');
    expect(listCharacters()[0].voiceName).toBe('destination-voice');
    expect(listWorlds()[0].description).toBe('A small port');
    expect((await getSession(session.id))?.transcript[0].text).toBe('Hello');
    expect(getCatalogProfile().displayName).toBe('Author');
    expect(listPublished()[0]).toMatchObject({ cid: 'cid-1', vrmWithheld: true });
    expect(await take()).toEqual(parsed);
    unsubscribe(); uncharacters();
  });

  it('merges disjoint edits in either order and resolves conflicts deterministically', async () => {
    const world = createWorld('one');
    const base = await take();
    const left = clone(base);
    const right = clone(base);
    left.records.worlds[0].updatedAt = 100;
    left.records.worlds[0].value.name = 'newer';
    right.records.worlds[0].updatedAt = 99;
    right.records.worlds[0].value.name = 'older';
    right.records.worlds.push({ id: 'world-other', updatedAt: 50, value: { ...right.records.worlds[0].value, id: 'world-other', name: 'another' } });
    right.records.worlds.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const merged = adapter.merge(left, right);
    expect(adapter.merge(right, left)).toEqual(merged);
    expect(merged.records.worlds.find((entry) => entry.id === world.id)?.value.name).toBe('newer');
    expect(merged.records.worlds.find((entry) => entry.id === 'world-other')?.value.name).toBe('another');
    expect(adapter.merge(merged, merged)).toEqual(merged);
    right.records.worlds.find((entry) => entry.id === world.id)!.updatedAt = 100;
    expect(adapter.merge(left, right)).toEqual(adapter.merge(right, left));
  });

  it('keeps independently created conversations and applies record tombstone precedence', async () => {
    const base = await take();
    const left = clone(base);
    const right = clone(base);
    const session = (id: string, text: string) => ({ id, title: id, participantIds: [], createdAt: 1, updatedAt: 2, transcript: [{ id: `${id}-line`, speakerId: 'user', text, timestamp: 2 }] });
    left.records.conversations.push({ id: 'a', updatedAt: 10, value: session('a', 'first') });
    right.records.conversations.push({ id: 'b', updatedAt: 11, value: session('b', 'second') });
    expect(adapter.merge(left, right).records.conversations.map((entry) => entry.value.transcript[0].text)).toEqual(['first', 'second']);
    right.tombstones.conversations.a = 10;
    expect(adapter.merge(left, right).records.conversations.map((entry) => entry.id)).toEqual(['b']);
    left.records.conversations[0].updatedAt = 12;
    const revived = adapter.merge(left, right);
    expect(revived.records.conversations.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(revived.tombstones.conversations.a).toBeUndefined();
  });

  it('keeps independently appended transcript entries in the same conversation', async () => {
    const session = createSession('shared');
    session.transcript.push({ id: 'base', speakerId: 'user', text: 'base', timestamp: 1 });
    saveSession(session);
    const base = await take();
    const left = clone(base);
    const right = clone(base);
    const a = left.records.conversations[0];
    const b = right.records.conversations[0];
    a.updatedAt += 1;
    b.updatedAt += 2;
    a.value.transcript.push({ id: 'left', speakerId: 'user', text: 'left', timestamp: 2 });
    b.value.transcript.push({ id: 'right', speakerId: 'user', text: 'right', timestamp: 3 });
    const merged = adapter.merge(left, right);
    expect(adapter.merge(right, left)).toEqual(merged);
    expect(adapter.merge(merged, merged)).toEqual(merged);
    expect(merged.records.conversations[0].value.transcript.map((entry) => entry.text)).toEqual(['base', 'left', 'right']);
    await adapter.apply(merged);
    expect((await getSession(session.id))?.transcript.map((entry) => entry.text)).toEqual(['base', 'left', 'right']);
    expect(await take()).toEqual(merged);
  });

  it('records deletions before subscription, prevents resurrection, and prunes old tombstones', async () => {
    const world = createWorld('gone');
    const character = createCharacter('gone');
    const session = createSession('gone');
    upsertPublishState({ characterId: character.id, visibility: 'public', cid: 'cid', publishedAt: 1, updatedAt: 2 });
    const old = await take();
    deleteWorld(world.id); deleteCharacter(character.id); deleteSession(session.id); removePublishState(character.id);
    const deleted = await take();
    for (const [name, recordId] of [['worlds', world.id], ['characters', character.id], ['conversations', session.id], ['published', character.id]] as const) {
      expect(deleted.tombstones[name][recordId]).toBeGreaterThan(old.records[name][0].updatedAt);
      expect(adapter.merge(deleted, old).records[name]).toEqual([]);
    }
    const expired = clone(deleted);
    expired.tombstones.worlds[world.id] = 1;
    expect(adapter.merge(expired, expired)).toEqual(expired);
    const meta = JSON.parse(localStorage.getItem('tc-town:vault-record-meta-v1')!);
    meta.tombstones.worlds[world.id] = 1;
    localStorage.setItem('tc-town:vault-record-meta-v1', JSON.stringify(meta));
    expect((await take()).tombstones.worlds[world.id]).toBeUndefined();
  });

  it('notifies on local edits, including transcript, profile, and evaluation deletion', async () => {
    const onChange = vi.fn();
    const unsubscribe = adapter.subscribe(onChange);
    const character = createCharacter('A');
    const world = createWorld('B');
    const session = createSession('C');
    renameSession(session.id, 'D');
    setCatalogProfile({ displayName: 'E' });
    localStorage.setItem('tc-town:evaluations', JSON.stringify({ [session.id]: [{ id: 'e', sessionId: session.id, evaluatedAt: 1, scores: {}, notes: '', averageLatencySeconds: null }] }));
    deleteEvaluationsForSession(session.id);
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(6);
    const state = await take();
    expect(state.tombstones.evaluations[JSON.stringify([session.id, 'e'])]).toBeDefined();
    unsubscribe();
    deleteCharacter(character.id); deleteWorld(world.id); deleteSession(session.id);
    const calls = onChange.mock.calls.length;
    setCatalogProfile({ displayName: 'F' });
    expect(onChange).toHaveBeenCalledTimes(calls);
  });

  it('does not notify or change shared data for model and voice settings alone', async () => {
    const character = createCharacter('A');
    const before = await take();
    const changed = vi.fn();
    const unsubscribe = adapter.subscribe(changed);
    character.llmProfileId = 'private-model';
    character.voiceName = 'private-voice';
    saveCharacter(character);
    expect(changed).not.toHaveBeenCalled();
    expect(await take()).toEqual(before);
    unsubscribe();
  });

  it('reads legacy inline transcripts and waits for queued writes', async () => {
    localStorage.setItem('tc-town:conversations', JSON.stringify([{ id: 'legacy', title: 'Legacy', participantIds: [], createdAt: 1, updatedAt: 2, transcript: [{ id: 'line', speakerId: 'user', text: 'kept', timestamp: 2 }] }]));
    const legacy = await take();
    expect(legacy.records.conversations[0].value.transcript[0].text).toBe('kept');
    vi.stubGlobal('localStorage', new MemoryStorage());
    await adapter.apply(legacy);
    expect((await getSession('legacy'))?.transcript[0].text).toBe('kept');

    const session = createSession('queued');
    await take();
    const gate = pauseNextWrite();
    session.transcript.push({ id: 'queued-line', speakerId: 'user', text: 'latest', timestamp: 3 });
    saveSession(session);
    await gate.started;
    let finished = false;
    const pending = take().then((state) => { finished = true; return state; });
    await Promise.resolve();
    expect(finished).toBe(false);
    gate.release();
    expect((await pending).records.conversations.find((entry) => entry.id === session.id)?.value.transcript[0].text).toBe('latest');
  });

  it('signals other tabs after a queued transcript has actually been written', async () => {
    const session = createSession('session');
    await take();
    const before = localStorage.getItem(TRANSCRIPT_EVENT_KEY);
    const changed = vi.fn();
    const unsubscribe = adapter.subscribe(changed);
    const gate = pauseNextWrite();
    session.transcript.push({ id: 'line', speakerId: 'user', text: 'latest', timestamp: 1 });
    saveSession(session);
    await gate.started;
    expect(localStorage.getItem(TRANSCRIPT_EVENT_KEY)).toBe(before);
    gate.release();
    await take();
    const after = localStorage.getItem(TRANSCRIPT_EVENT_KEY);
    expect(after).not.toBe(before);
    changed.mockClear();
    window.dispatchEvent(new TestStorageEvent('storage', { key: TRANSCRIPT_EVENT_KEY, newValue: after }));
    expect(changed).toHaveBeenCalledTimes(1);
    changed.mockClear();
    await adapter.apply(await take());
    expect(localStorage.getItem(TRANSCRIPT_EVENT_KEY)).toBe(after);
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('detects edits made while restoring and preserves them on retry', async () => {
    createSession('session');
    const remote = clone(await take());
    remote.records.worlds.push({ id: 'remote-world', updatedAt: Date.now(), value: { id: 'remote-world', name: 'Remote', description: '', createdAt: '2026-01-01', updatedAt: '2026-01-01' } });
    const gate = pauseNextWrite();
    const restoring = Promise.resolve(adapter.apply(remote));
    await gate.started;
    const local = createWorld('Local');
    gate.release();
    await expect(restoring).resolves.toBeUndefined();
    expect(listWorlds().some((world) => world.id === local.id)).toBe(true);
    await adapter.apply(remote);
    expect(listWorlds().map((world) => world.name).sort()).toEqual(['Local', 'Remote']);
  });

  it('does not overwrite a concurrent shared-library change made outside this app', async () => {
    createSession('session');
    const remote = clone(await take());
    const gate = pauseNextWrite();
    const restoring = Promise.resolve(adapter.apply(remote));
    await gate.started;
    const bytes = new Uint8Array([21, 22, 23]);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const checksum = [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('tc-vrm-viewer', 1);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('models', 'readwrite');
        tx.objectStore('models').put({ id: 'external-model', folderId: 'library', name: 'external.vrm', mimeType: 'model/gltf-binary', size: bytes.length, dataUrl: 'data:model/gltf-binary;base64,FRYX', checksum, version: 1, starred: false, createdAt: '2026-01-01', updatedAt: '2026-01-01' });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      request.onerror = () => reject(request.error);
    });
    gate.release();
    await expect(restoring).resolves.toBeUndefined();
    expect((await listVrmModels()).map((model) => model.id)).toContain('external-model');
    await adapter.apply(remote);
    expect((await listVrmModels()).map((model) => model.id)).toContain('external-model');
  });

  it('marks restore refreshes so catalog publishing can ignore them', async () => {
    createCharacter('A');
    const state = await take();
    const origins: boolean[] = [];
    const unsubscribe = subscribeCharacters(() => origins.push(isVaultRefresh()));
    await adapter.apply(state);
    expect(origins).toContain(true);
    createCharacter('B');
    expect(origins.at(-1)).toBe(false);
    unsubscribe();
  });

  it('rejects malformed, oversized, non-JSON and secret-bearing fields', async () => {
    createCharacter('A');
    const base = await take();
    expect(() => adapter.parse(null)).toThrow();
    for (const corrupt of [
      { ...base, v: 2 },
      { ...base, apiKey: 'secret' },
      { ...base, extra: undefined },
      { ...base, records: { ...base.records, worlds: 'bad' } },
      { ...base, tombstones: { ...base.tombstones, worlds: { x: -1 } } },
    ]) expect(() => adapter.parse(corrupt)).toThrow();
    const withKey = clone(base) as VaultState & { records: { characters: Array<{ value: { apiKey?: string } }> } };
    withKey.records.characters[0].value.apiKey = 'secret';
    expect(() => adapter.parse(withKey)).toThrow();
    const huge = clone(base);
    huge.records.characters[0].value.sheet.notes = 'x'.repeat(2 * 1024 * 1024 + 1);
    expect(() => adapter.parse(huge)).toThrow();
    const nan = clone(base); nan.records.characters[0].updatedAt = NaN;
    expect(() => adapter.parse(nan)).toThrow();
  });

  it('lists, verifies, reads and restores image and VRM parts', async () => {
    const image = new Uint8Array([1, 2, 3, 4]);
    const vrm = new Uint8Array([10, 20, 30, 40, 50]);
    await putBlob('original-image', new Blob([image]));
    const model = await importVrmFile(new File([vrm], 'model.vrm', { type: 'model/gltf-binary' }));
    const a = createCharacter('Image');
    a.avatar = { kind: 'image', blobKey: 'original-image', mime: 'image/png' };
    saveCharacter(a);
    const b = createCharacter('Model');
    b.avatar = { kind: 'vrm', blobKey: model.id, checksum: model.checksum, fileName: 'model.vrm' };
    saveCharacter(b);
    const c = createCharacter('Shared image');
    c.avatar = { kind: 'image', blobKey: 'original-image', mime: 'image/png' };
    saveCharacter(c);
    const state = await take();
    const parts = adapter.parts!;
    const listed = parts.list(state);
    expect(listed).toHaveLength(2);
    const imageRef = state.records.characters.find((entry) => entry.id === a.id)!.value.avatar!;
    const vrmRef = state.records.characters.find((entry) => entry.id === b.id)!.value.avatar!;
    expect(imageRef.part).toMatch(/^f:[0-9a-f]{64}$/);
    expect(await parts.read(imageRef.part!)).toEqual(image);
    expect(await parts.read(vrmRef.part!)).toEqual(vrm);
    await deleteBlob(imageRef.part!); await deleteBlob(vrmRef.part!); await deleteVrmModel(model.id);
    vi.stubGlobal('localStorage', new MemoryStorage());
    kv.clear();
    const changes = vi.fn(); const unsubscribe = adapter.subscribe(changes);
    await adapter.apply(state);
    expect(await parts.has(imageRef.part!)).toBe(false);
    expect(await take()).toEqual(state);
    await expect(parts.write(imageRef.part!, vrm)).rejects.toThrow();
    await parts.write(imageRef.part!, image);
    await parts.write(vrmRef.part!, vrm);
    expect(await parts.has(imageRef.part!)).toBe(true);
    expect(new Uint8Array(await (await getBlob(imageRef.part!))!.arrayBuffer())).toEqual(image);
    const restored = listCharacters().find((character) => character.id === b.id)!.avatar!;
    if (restored.kind !== 'vrm') throw new Error('Expected a VRM avatar');
    expect(await getVrmBytesForAvatar(restored.blobKey, restored.checksum)).toEqual(vrm);
    deleteCharacter(a.id);
    expect(await parts.has(imageRef.part!)).toBe(true);
    expect(listCharacters().find((character) => character.id === c.id)?.avatar?.blobKey).toBe(imageRef.part);
    expect(changes).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('lists oversized avatars for omission without duplicating them in the part cache', async () => {
    const size = adapter.parts!.maxBytes! + 1;
    await putBlob('large-image', new Blob([new Uint8Array(size)]));
    const character = createCharacter('Large');
    character.avatar = { kind: 'image', blobKey: 'large-image', mime: 'image/png' };
    saveCharacter(character);
    const state = await take();
    const [part] = adapter.parts!.list(state);
    expect(part.size).toBe(size);
    expect(await getBlob(part.id)).toBeUndefined();
    expect((await getBlob('large-image'))?.size).toBe(size);
  });

  it('restores and deletes VRM library models even when no character uses them', async () => {
    const changed = vi.fn();
    const unsubscribe = adapter.subscribe(changed);
    const bytes = new Uint8Array([9, 8, 7, 6]);
    const model = await importVrmFile(new File([bytes], 'unassigned.vrm', { type: 'model/gltf-binary' }));
    expect(changed).toHaveBeenCalledTimes(1);
    const state = await take();
    const record = state.records.vrmModels.find((entry) => entry.id === model.id)!;
    expect(record.value.name).toBe('unassigned.vrm');
    expect(adapter.parts!.list(state)).toEqual([{ id: record.value.part, size: bytes.length }]);
    await deleteVrmModel(model.id);
    await deleteBlob(record.value.part);
    vi.stubGlobal('localStorage', new MemoryStorage());
    changed.mockClear();
    await adapter.apply(state);
    expect(await listVrmModels()).toEqual([]);
    expect(await take()).toEqual(state);
    expect(changed).not.toHaveBeenCalled();
    await adapter.parts!.write(record.value.part, bytes);
    expect((await listVrmModels()).find((item) => item.id === model.id)?.name).toBe('unassigned.vrm');
    expect(await take()).toEqual(state);
    expect(changed).not.toHaveBeenCalled();
    await deleteVrmModel(model.id);
    const deleted = await take();
    expect(deleted.tombstones.vrmModels[model.id]).toBeGreaterThan(record.updatedAt);
    expect(adapter.merge(deleted, state).records.vrmModels).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('uses cached VRM parts immediately and applies library tombstones', async () => {
    const bytes = new Uint8Array([4, 3, 2, 1]);
    const model = await importVrmFile(new File([bytes], 'cached.vrm', { type: 'model/gltf-binary' }));
    const source = await take();
    const entry = source.records.vrmModels.find((item) => item.id === model.id)!;
    await deleteVrmModel(model.id);
    vi.stubGlobal('localStorage', new MemoryStorage());
    const changed = vi.fn(); const unsubscribe = adapter.subscribe(changed);
    await adapter.apply(source);
    expect(await adapter.parts!.has(entry.value.part)).toBe(true);
    expect((await listVrmModels()).map((item) => item.id)).toContain(model.id);
    expect(await take()).toEqual(source);
    const deleted = clone(source);
    deleted.records.vrmModels = [];
    deleted.tombstones.vrmModels[model.id] = entry.updatedAt + 1;
    await adapter.apply(deleted);
    expect(await listVrmModels()).toEqual([]);
    expect((await take()).tombstones.vrmModels[model.id]).toBe(entry.updatedAt + 1);
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('rejects inconsistent sizes for a content-addressed part', async () => {
    const bytes = new Uint8Array([7, 7]);
    const model = await importVrmFile(new File([bytes], 'one.vrm'));
    const state = await take();
    const other = clone(state);
    other.records.vrmModels.find((item) => item.id === model.id)!.value.size++;
    expect(() => adapter.merge(state, other)).toThrow('Inconsistent part size');
    await expect(adapter.parts!.write(state.records.vrmModels[0].value.part, new Uint8Array([7]))).rejects.toThrow();
  });

  it('repairs a corrupt cached part from its source and rejects corrupt restored bytes', async () => {
    const bytes = new Uint8Array([80, 81, 82]);
    await putBlob('source-image', new Blob([bytes]));
    const character = createCharacter('Image');
    character.avatar = { kind: 'image', blobKey: 'source-image', mime: 'image/png' };
    saveCharacter(character);
    const state = await take();
    const part = adapter.parts!.list(state)[0].id;
    await putBlob(part, new Blob([new Uint8Array([0])]));
    expect(await adapter.parts!.has(part)).toBe(false);
    expect(await take()).toEqual(state);
    expect(await adapter.parts!.read(part)).toEqual(bytes);
    vi.stubGlobal('localStorage', new MemoryStorage());
    await adapter.apply(state);
    await putBlob(part, new Blob([new Uint8Array([0])]));
    await expect(take()).rejects.toThrow('Corrupt avatar part');
  });

  it('does not republish restored catalog entries but still publishes later edits', async () => {
    await import('../catalog');
    const character = createCharacter('Catalog');
    upsertPublishState({ characterId: character.id, visibility: 'unlisted', cid: 'old-cid', publishedAt: 1, updatedAt: 2 });
    const state = await take();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await adapter.apply(state);
      const applied = localStorage.getItem('tc-town:characters');
      await take();
      window.dispatchEvent(new TestStorageEvent('storage', { key: 'tc-town:characters', newValue: applied }));
      await vi.advanceTimersByTimeAsync(2500);
      expect(upload).not.toHaveBeenCalled();
      character.sheet.summary = 'Edited';
      saveCharacter(character);
      await vi.advanceTimersByTimeAsync(2500);
      expect(upload).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  kv: new Map<string, Uint8Array>(),
  gate: null as null | { start(): void; wait: Promise<void> },
  reply: '',
}));
vi.mock('../mistClient', () => ({
  NODE_ID_STORAGE_KEY: 'test-node', subscribeEvent: () => () => {},
  getNode: async () => ({}), storage_add: async () => 'cid',
  storage_kv_get: async (key: string) => io.kv.get(key),
  storage_kv_set: async (key: string, bytes: Uint8Array) => {
    const gate = io.gate;
    if (gate) { io.gate = null; gate.start(); await gate.wait; }
    io.kv.set(key, bytes.slice());
  },
  storage_kv_delete: async (key: string) => { io.kv.delete(key); },
}));
vi.mock('../llm', () => ({ requestChatCompletion: async () => io.reply || JSON.stringify({ notes: 'evaluated', suggestions: ['detail'] }) }));

// Run the view's hooks without a DOM; inspect the real returned input handlers.
const hooks = vi.hoisted(() => ({
  slots: [] as any[], cursor: 0, pending: [] as Array<() => void>, dirty: false,
}));
vi.mock('preact/hooks', () => ({
  useState(initial: any) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { value: typeof initial === 'function' ? initial() : initial };
    return [hooks.slots[index].value, (next: any) => {
      const old = hooks.slots[index].value;
      const value = typeof next === 'function' ? next(old) : next;
      if (!Object.is(old, value)) { hooks.slots[index].value = value; hooks.dirty = true; }
    }];
  },
  useRef(initial: any) {
    const index = hooks.cursor++;
    return hooks.slots[index] ??= { current: initial };
  },
  useEffect(effect: () => void | (() => void), dependencies: any[]) {
    const index = hooks.cursor++, old = hooks.slots[index];
    if (!old || dependencies.some((value, i) => !Object.is(value, old.dependencies[i]))) {
      hooks.pending.push(() => {
        old?.cleanup?.();
        hooks.slots[index] = { dependencies, cleanup: effect() };
      });
    }
  },
}));
vi.mock('../../hooks/useAppSettings', () => ({ useAppSettings: () => ({ language: 'ja' }) }));
vi.mock('../../components/CharacterAvatar', () => ({ CharacterAvatar: () => null }));

import { createVaultAdapter } from './adapter';
import { createCharacter, deleteCharacter, listCharacters, saveCharacter } from '../characterStorage';
import { createWorld, deleteWorld, listWorlds, saveWorld } from '../worlds';
import { ConversationEngine, createSession, deleteSession, getSession, renameSession, saveSession } from '../conversation';
import { getCatalogProfile, removePublishState, setCatalogProfile, upsertPublishState } from '../catalogStore';
import { evaluateSession, deleteEvaluationsForSession } from '../evaluation';
import { evaluateCharacterSheet, deleteCharacterEvaluations } from '../characterEvaluation';
import { deleteVrmModel, importVrmFile, listVrmModels } from '../../vrm/library';
import { importExportedCharacters, importWorldSettings } from '../exportImport';
import { autoFillCharacterSheet, growFromConversation, improveCharacterSheetField, sendInterviewMessage } from '../growth';
import { WorldsView } from '../../views/WorldsView';
import { writeStorage } from './storageTransaction';
import { deleteBlob } from '../idbBlobStore';

const META = 'tc-town:vault-record-meta-v1';
class MemoryStorage implements Storage {
  data = new Map<string, string>();
  failKey: string | null = null;
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) {
    if (key === this.failKey) { this.failKey = null; throw new DOMException('quota', 'QuotaExceededError'); }
    this.data.set(String(key), String(value));
  }
}
class TestStorageEvent extends Event {
  key: string | null;
  newValue: string | null;
  constructor(type: string, options: { key?: string; newValue?: string } = {}) {
    super(type); this.key = options.key ?? null; this.newValue = options.newValue ?? null;
  }
}
const adapter = createVaultAdapter();
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const snapshot = async () => await adapter.snapshot();
let storage: MemoryStorage;
const cleanups: Array<() => void> = [];
function pauseWrite() {
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  io.gate = { start, wait };
  return { started, release };
}
beforeEach(async () => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('StorageEvent', TestStorageEvent);
  io.kv.clear(); io.gate = null; io.reply = '';
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('tc-vrm-viewer');
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
  });
});
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('vault persistence regressions', () => {
  it('B1: rolls back transcripts, VRMs, and earlier keys if a later apply write fails', async () => {
    createCharacter('local character'); createWorld('local world');
    const session = createSession('session');
    const model = await importVrmFile(new File([new Uint8Array([91, 92])], 'local.vrm'));
    const base = await snapshot();
    const remote = clone(base);
    remote.records.characters[0].updatedAt += 1000;
    remote.records.characters[0].value.sheet.name = 'remote character';
    remote.records.worlds[0].updatedAt += 1000;
    remote.records.worlds[0].value.name = 'remote world';
    remote.records.conversations[0].updatedAt += 1000;
    remote.records.conversations[0].value.transcript.push({ id: 'remote-line', speakerId: 'user', text: 'remote', timestamp: Date.now() });
    remote.tombstones.vrmModels[model.id] = remote.records.vrmModels[0].updatedAt + 1000;
    remote.records.vrmModels = [];
    storage.failKey = 'tc-town:worlds';
    await expect(adapter.apply(remote)).rejects.toThrow('quota');
    expect.soft(listCharacters()[0].sheet.name).toBe('local character');
    expect.soft((await getSession(session.id))?.transcript).toEqual([]);
    expect.soft((await listVrmModels()).map((item) => item.id)).toContain(model.id);
    expect.soft(listWorlds()[0].name).toBe('local world');
  });

  it('B2: skips another tab transcript changed during apply', async () => {
    const session = createSession('session');
    const state = await snapshot();
    const gate = pauseWrite();
    const applying = Promise.resolve(adapter.apply(state));
    const outcome = applying.then(() => null, (error) => error);
    await gate.started;
    // Another tab has an independent transcript queue and can finish this write now.
    const line = { id: 'other-tab-line', speakerId: 'user', text: 'new user edit', timestamp: Date.now() };
    io.kv.set(`tc-town:conversation:${session.id}`, new TextEncoder().encode(JSON.stringify([line])));
    localStorage.setItem('tc-town:conversations', JSON.stringify([{ ...session, transcript: undefined, updatedAt: session.updatedAt + 1 }]));
    gate.release();
    expect(await outcome).toBeNull();
    expect((await getSession(session.id))?.transcript).toEqual([line]);
  });

  it('B3: a metadata quota failure during a legacy delete cannot permit resurrection', async () => {
    const world = { id: 'legacy-world', name: 'legacy', description: '', createdAt: '2025-01-01', updatedAt: '2025-01-01' };
    const remote = await snapshot();
    // Legacy records were saved before tracking was installed; no per-record revision exists.
    localStorage.removeItem(META);
    localStorage.setItem('tc-town:worlds', JSON.stringify([world]));
    remote.records.worlds = [{ id: world.id, updatedAt: Date.now() - 86_400_000, value: world }];
    storage.failKey = META;
    deleteWorld(world.id);
    const local = await snapshot();
    const rolledBack = listWorlds().some((item) => item.id === world.id);
    const deletionRecorded = local.tombstones.worlds[world.id] !== undefined;
    expect.soft(rolledBack || deletionRecorded).toBe(true);
    if (!rolledBack) expect(adapter.merge(local, remote).records.worlds).toEqual([]);
  });

  it('B4: an untracked legacy profile receives a persisted baseline before merge', async () => {
    localStorage.setItem('tc-town:catalog-profile-v1', JSON.stringify({ displayName: 'recent local edit' }));
    const local = await snapshot();
    const remote = clone(local);
    remote.records.profile[0].updatedAt = Date.now() - 86_400_000;
    remote.records.profile[0].value.displayName = 'stale remote';
    await adapter.apply(adapter.merge(local, remote));
    expect(getCatalogProfile().displayName).toBe('recent local edit');
  });

  it('S1: rejects revisions and tombstones more than 366 days ahead', async () => {
    createWorld('world');
    const record = await snapshot();
    record.records.worlds[0].updatedAt = Date.now() + 367 * 86_400_000;
    expect.soft(() => adapter.parse(record)).toThrow();
    const tombstone = await snapshot();
    tombstone.tombstones.worlds.missing = 8_640_000_000_000_000;
    expect.soft(() => adapter.parse(tombstone)).toThrow();
  });

  it('S1b: valid accepted remote revisions do not permanently break snapshots after user edits', async () => {
    const world = createWorld('world');
    const remote = await snapshot();
    remote.records.worlds[0].updatedAt = Date.now() + 365 * 86_400_000;
    // A valid future revision must still permit a monotonic local edit.
    await adapter.apply(adapter.parse(remote));
    saveWorld({ ...world, name: 'user edit' });
    await expect(snapshot()).resolves.toBeDefined();
  });

  it('S2: moves large inline data URLs in transcript Markdown into parts', async () => {
    const session = createSession('inline attachment');
    const dataUrl = `data:image/png;base64,${'AAAA'.repeat(8192)}`;
    session.transcript.push({ id: 'image', speakerId: 'user', text: `[attachment](${dataUrl})`, timestamp: Date.now() });
    saveSession(session);
    const state = await snapshot();
    expect.soft(JSON.stringify(state).includes(dataUrl)).toBe(false);
    expect.soft(adapter.parts!.list(state)).toHaveLength(1);
  });

  it('S3: refreshes the selected world draft so the next edit cannot undo restored fields', async () => {
    createWorld('original name');
    hooks.slots = []; hooks.pending = []; hooks.dirty = false;
    Object.assign(window, {
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    });
    function render() {
      let tree: any;
      for (let i = 0; i < 10; i++) {
        hooks.cursor = 0; hooks.dirty = false;
        tree = WorldsView();
        for (const effect of hooks.pending.splice(0)) effect();
        if (!hooks.dirty) return tree;
      }
      throw new Error('View did not settle');
    }
    function find(node: any, predicate: (value: any) => boolean): any {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
      if (predicate(node)) return node;
      return find(node.props?.children, predicate);
    }
    render();
    cleanups.push(() => { for (const slot of hooks.slots) slot?.cleanup?.(); hooks.slots = []; });
    const remote = await snapshot();
    remote.records.worlds[0].updatedAt += 1000;
    remote.records.worlds[0].value.description = 'restored description';
    await adapter.apply(remote);
    const tree = render();
    expect.soft(find(tree, (node) => node.type === 'textarea').props.value).toBe('restored description');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const input = find(tree, (node) => node.type === 'input' && node.props.value === 'original name');
    const onInput = input.props.onInput ?? input.props.oninput;
    expect(typeof onInput, JSON.stringify(Object.keys(input.props))).toBe('function');
    onInput({ target: { value: 'new local name' } });
    render();
    await vi.advanceTimersByTimeAsync(600);
    expect(listWorlds()[0].description).toBe('restored description');
  });
});

describe('notification and compatibility controls', () => {
  it('notifies separately for every persistent edit route used by the app', async () => {
    const changed = vi.fn(); cleanups.push(adapter.subscribe(changed));
    async function check(label: string, action: () => unknown | Promise<unknown>) {
      changed.mockClear(); await action();
      expect(changed.mock.calls.length, label).toBeGreaterThan(0);
    }
    let character!: ReturnType<typeof createCharacter>;
    let world!: ReturnType<typeof createWorld>;
    let session!: ReturnType<typeof createSession>;
    await check('character create', () => { character = createCharacter('person'); });
    await check('sheet edit, avatar, world assignment, generated growth all saveCharacter', () => {
      character.sheet.notes = 'changed'; saveCharacter(character);
    });
    await check('character file import and catalog import', () => importExportedCharacters([{ ...character, sheet: { ...character.sheet, persona: 'import' }, avatar: null }]));
    await check('world create', () => { world = createWorld('world'); });
    await check('character world assignment', () => { character.worldId = world.id; saveCharacter(character); });
    await check('avatar image/VRM selection', () => { character.avatar = { kind: 'image', blobKey: 'missing-image', mime: 'image/png' }; saveCharacter(character); });
    await check('avatar clear', () => { character.avatar = null; saveCharacter(character); });
    for (const [label, action] of [
      ['interview growth', () => sendInterviewMessage(character, [], 'hello')],
      ['conversation growth', () => growFromConversation(character, [])],
      ['generated auto-fill', () => autoFillCharacterSheet(character)],
      ['generated field improvement', () => improveCharacterSheetField(character, 'persona')],
    ] as const) {
      io.reply = '```json\n' + JSON.stringify({ persona: label }) + '\n```';
      await check(label, action);
    }
    io.reply = '';
    await check('world editor, template and generated enrichment all saveWorld', () => saveWorld({ ...world, description: 'edited' }));
    await check('world file and catalog import', () => importWorldSettings([{ ...world, description: 'imported' }]));
    await check('session create', () => { session = createSession('session', [character.id]); });
    const engine = new ConversationEngine(session);
    await check('sidebar rename', () => renameSession(session.id, 'renamed'));
    await check('engine title', () => engine.setTitle('engine title'));
    await check('engine participants', () => engine.setParticipants([]));
    await check('user transcript append', () => engine.sendUserMessage('hello', []));
    await check('generated transcript append persistence', () => { session.transcript.push({ id: 'reply', speakerId: character.id, text: 'reply', timestamp: Date.now() }); saveSession(session); });
    await check('profile', () => setCatalogProfile({ displayName: 'author' }));
    await check('publish and auto-republish', () => upsertPublishState({ characterId: character.id, visibility: 'public', cid: 'cid', publishedAt: 1, updatedAt: 2 }));
    await check('unpublish', () => removePublishState(character.id));
    await check('conversation evaluation create', () => evaluateSession(session, new Map([[character.id, character]])));
    await check('conversation evaluation delete', () => deleteEvaluationsForSession(session.id));
    await check('character evaluation create', () => evaluateCharacterSheet(character));
    await check('character evaluation delete', () => deleteCharacterEvaluations(character.id));
    let model!: Awaited<ReturnType<typeof importVrmFile>>;
    await check('VRM import', async () => { model = await importVrmFile(new File([new Uint8Array([11, 12])], 'model.vrm')); });
    await check('VRM delete', () => deleteVrmModel(model.id));
    await check('session delete', () => deleteSession(session.id));
    await check('world delete', () => deleteWorld(world.id));
    await check('character delete', () => deleteCharacter(character.id));
    engine.dispose();
    await snapshot();
  });

  it('apply does not notify, legacy inline sessions load, and excluded settings stay out', async () => {
    localStorage.setItem('tc-town:conversations', JSON.stringify([{ id: 'old', title: 'old', participantIds: [], createdAt: 1, updatedAt: 2, transcript: [{ id: 'line', speakerId: 'user', text: 'kept', timestamp: 2 }] }]));
    localStorage.setItem('tc-shared-llm-config-v1', JSON.stringify({ apiKey: 'SECRET_API' }));
    localStorage.setItem('tc-vault:settings-v1', JSON.stringify({ code: 'SECRET_CODE' }));
    localStorage.setItem('tc-town:settings', JSON.stringify({ theme: 'SECRET_THEME' }));
    const state = await snapshot();
    expect(state.records.conversations[0].value.transcript[0].text).toBe('kept');
    expect(JSON.stringify(state)).not.toMatch(/SECRET_(API|CODE|THEME)/);
    const changed = vi.fn(); cleanups.push(adapter.subscribe(changed));
    await adapter.apply(state);
    expect(changed).not.toHaveBeenCalled();
  });

  it('merge stays pure, commutative and idempotent across transcript order conflicts', async () => {
    const session = createSession('session');
    session.transcript = ['a', 'b', 'c'].map((id) => ({ id, speakerId: 'user', text: id, timestamp: 1 }));
    saveSession(session);
    const a = await snapshot(), b = clone(a);
    b.records.conversations[0].value.transcript.reverse();
    const original = clone([a, b]);
    expect(adapter.merge(a, b)).toEqual(adapter.merge(b, a));
    expect(adapter.merge(a, a)).toEqual(a);
    expect([a, b]).toEqual(original);
  });
});


describe('revision and transaction invariants', () => {
  it('persists one legacy baseline and includes later child edits', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    localStorage.setItem('tc-town:catalog-profile-v1', JSON.stringify({ displayName: 'legacy' }));
    const first = await snapshot();
    expect(first.records.profile[0].updatedAt).toBe(now);
    expect(JSON.parse(localStorage.getItem(META)!).baseline).toBe(now);
    clock.mockReturnValue(now + 2000);
    localStorage.setItem('tc-town:worlds', JSON.stringify([{ id: 'legacy', name: 'world', description: '', createdAt: '2025-01-01', updatedAt: '2025-01-01' }]));
    localStorage.setItem('tc-town:conversations', JSON.stringify([{ id: 'legacy-chat', title: 'chat', participantIds: [], createdAt: 1, updatedAt: 2, transcript: [{ id: 'line', speakerId: 'user', text: 'later', timestamp: now + 1000 }] }]));
    const later = await snapshot();
    expect(later.records.worlds[0].updatedAt).toBe(now);
    expect(later.records.profile[0].updatedAt).toBe(now);
    expect(later.records.conversations[0].updatedAt).toBe(now + 1000);
  });

  it('preserves edits between snapshot and apply even when remote revisions are higher', async () => {
    const world = createWorld('initial');
    const base = await snapshot();
    const remote = clone(base);
    remote.records.worlds[0].updatedAt += 10000;
    remote.records.worlds[0].value.name = 'remote';
    saveWorld({ ...world, name: 'edited after snapshot' });
    await adapter.apply(adapter.merge(base, remote));
    expect(listWorlds()[0].name).toBe('edited after snapshot');
    expect((await snapshot()).records.worlds[0].value.name).toBe('edited after snapshot');
  });

  it('skips only the record changed while staging, including remote deletion conflicts', async () => {
    const a = createWorld('a'), b = createWorld('b');
    createSession('staging');
    const remote = clone(await snapshot());
    const recordA = remote.records.worlds.find((record) => record.id === a.id)!;
    const recordB = remote.records.worlds.find((record) => record.id === b.id)!;
    remote.tombstones.worlds[a.id] = recordA.updatedAt + 10000;
    remote.records.worlds = remote.records.worlds.filter((record) => record.id !== a.id);
    recordB.updatedAt += 10000; recordB.value.name = 'remote b';
    const gate = pauseWrite();
    const restoring = Promise.resolve(adapter.apply(remote));
    await gate.started;
    saveWorld({ ...a, name: 'local a' });
    gate.release();
    await restoring;
    expect(listWorlds().map((world) => world.name).sort()).toEqual(['local a', 'remote b']);
    const next = await snapshot();
    expect(next.tombstones.worlds[a.id]).toBeUndefined();
  });

  it('retains local tombstones when a remote record has a newer clock', async () => {
    const world = createWorld('gone');
    const remote = clone(await snapshot());
    remote.records.worlds[0].updatedAt += 10000;
    deleteWorld(world.id);
    await adapter.apply(remote);
    expect(listWorlds()).toEqual([]);
    expect((await snapshot()).tombstones.worlds[world.id]).toBeDefined();
  });

  it.each(['tc-town:worlds', 'tc-town:catalog-profile-v1', 'tc-town:vault-pending-text-v1', META])('rolls back every authoritative store when %s fails', async (key) => {
    createCharacter('local'); createWorld('local'); createSession('local');
    setCatalogProfile({ displayName: 'local' });
    const remote = clone(await snapshot());
    for (const name of ['characters', 'worlds', 'profile'] as const) remote.records[name][0].updatedAt += 1000;
    remote.records.characters[0].value.sheet.name = 'remote';
    remote.records.worlds[0].value.name = 'remote';
    remote.records.profile[0].value.displayName = 'remote';
    const original = new Map(storage.data);
    storage.failKey = key;
    await expect(adapter.apply(remote)).rejects.toThrow('quota');
    for (const [name, value] of original) expect(storage.getItem(name), name).toBe(value);
    expect(listCharacters()[0].sheet.name).toBe('local');
    expect(listWorlds()[0].name).toBe('local');
  });

  it('rolls back synchronous stores if the IndexedDB transaction aborts after its writes', async () => {
    const model = await importVrmFile(new File([new Uint8Array([71, 72])], 'local.vrm'));
    createCharacter('local');
    const remote = clone(await snapshot());
    remote.records.characters[0].updatedAt += 1000;
    remote.records.characters[0].value.sheet.name = 'remote';
    remote.records.vrmModels[0].updatedAt += 1000;
    remote.records.vrmModels[0].value.name = 'remote.vrm';
    const original = IDBObjectStore.prototype.put;
    let aborted = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = key === undefined ? original.call(this, value) : original.call(this, value, key);
      if (this.name === 'models' && (value as { id: string }).id === model.id && !aborted) {
        aborted = true;
        request.addEventListener('success', () => this.transaction.abort(), { once: true });
      }
      return request;
    });
    const before = new Map(storage.data);
    await expect(adapter.apply(remote)).rejects.toThrow('aborted');
    for (const [key, value] of before) expect(storage.getItem(key), key).toBe(value);
    expect(listCharacters()[0].sheet.name).toBe('local');
    expect((await listVrmModels())[0].name).toBe('local.vrm');
  });

  it('retries each failed rollback after restoring the other keys', () => {
    storage.setItem('a', 'old a'); storage.setItem('b', 'old b'); storage.setItem('c', 'old c');
    const original = storage.setItem.bind(storage);
    const failed = new Set<string>();
    const calls: string[] = [];
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      calls.push(key + ':' + value);
      if (key === 'c' && value === 'new c' || value.startsWith('old') && !failed.has(key)) {
        failed.add(key); throw new DOMException('quota', 'QuotaExceededError');
      }
      original(key, value);
    });
    expect(() => writeStorage([['a', 'new a'], ['b', 'new b'], ['c', 'new c']])).toThrow('quota');
    expect(calls.slice(3)).toEqual(['b:old b', 'a:old a', 'b:old b', 'a:old a']);
    expect(storage.getItem('a')).toBe('old a'); expect(storage.getItem('b')).toBe('old b');
  });

  it.each(['characters', 'worlds', 'published', 'evaluations', 'characterEvaluations', 'conversations', 'vrmModels'] as const)('keeps %s live when deleting its tombstone fails', async (name) => {
    const character = createCharacter('local'), world = createWorld('local'), session = createSession('local');
    upsertPublishState({ characterId: character.id, cid: 'cid', visibility: 'public', publishedAt: 1, updatedAt: 2 });
    await evaluateSession(session, new Map([[character.id, character]]));
    await evaluateCharacterSheet(character);
    const model = await importVrmFile(new File([new Uint8Array([81])], 'local.vrm'));
    const before = await snapshot();
    const actions = {
      characters: () => deleteCharacter(character.id), worlds: () => deleteWorld(world.id),
      published: () => removePublishState(character.id), evaluations: () => deleteEvaluationsForSession(session.id),
      characterEvaluations: () => deleteCharacterEvaluations(character.id), conversations: () => deleteSession(session.id),
      vrmModels: () => deleteVrmModel(model.id),
    };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    storage.failKey = META;
    try { await actions[name](); } catch (error) { expect(error).toBeInstanceOf(DOMException); }
    warning.mockRestore();
    const after = await snapshot();
    expect(after.records[name]).toEqual(before.records[name]);
    expect(after.tombstones[name]).toEqual(before.tombstones[name]);
  });

  it('restores inline attachment parts after apply without exposing tokens or undoing later edits', async () => {
    const session = createSession('attachment');
    const dataUrl = 'data:image/png;base64,' + 'AAAA'.repeat(8192);
    session.transcript = [{ id: 'image', speakerId: 'user', text: '[image](' + dataUrl + ')', timestamp: Date.now() }];
    saveSession(session);
    const state = await snapshot();
    const [part] = adapter.parts!.list(state);
    const bytes = await adapter.parts!.read(part.id);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(JSON.stringify(state).length).toBeLessThan(8000);
    await deleteBlob(part.id);
    vi.stubGlobal('localStorage', new MemoryStorage()); io.kv.clear();
    await adapter.apply(state);
    expect((await getSession(session.id))!.transcript[0].text).not.toContain('tc-town-attachment:');
    expect(await snapshot()).toEqual(state);
    renameSession(session.id, 'local rename');
    await adapter.parts!.write(part.id, bytes!);
    expect(localStorage.getItem('tc-town:vault-pending-text-v1')).toBe('{}');
    expect((await getSession(session.id))!.title).toBe('local rename');
    expect((await getSession(session.id))!.transcript[0].text).toBe(session.transcript[0].text);
    const hydrated = await snapshot();
    expect(adapter.parts!.list(hydrated)).toEqual([part]);
    expect(JSON.stringify(hydrated)).not.toContain(dataUrl);
  });

  it('keeps restored transcripts readable through later queued saves and renames', async () => {
    const session = createSession('original');
    session.transcript = [{ id: 'first', speakerId: 'user', text: 'original', timestamp: Date.now() }];
    saveSession(session);
    const state = await snapshot();
    await adapter.apply(state);
    const editing = (await getSession(session.id))!;
    editing.transcript.push({ id: 'second', speakerId: 'user', text: 'new edit', timestamp: Date.now() });
    const gate = pauseWrite();
    saveSession(editing);
    await gate.started;
    expect((await getSession(session.id))!.transcript[0].text).toBe('original');
    renameSession(session.id, 'renamed during save');
    gate.release();
    await snapshot();
    const saved = (await getSession(session.id))!;
    expect(saved.title).toBe('renamed during save');
    expect(saved.transcript.map((entry) => entry.text)).toEqual(['original', 'new edit']);
  });

  it('keeps the previous restored transcript when a later write fails and recovers on the next edit', async () => {
    const session = createSession('original');
    session.transcript = [{ id: 'first', speakerId: 'user', text: 'original', timestamp: Date.now() }];
    saveSession(session);
    await adapter.apply(await snapshot());
    const editing = (await getSession(session.id))!;
    editing.transcript.push({ id: 'second', speakerId: 'user', text: 'new edit', timestamp: Date.now() });
    vi.spyOn(io.kv, 'set').mockImplementationOnce(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    saveSession(editing);
    await expect(snapshot()).rejects.toThrow('quota');
    expect((await getSession(session.id))!.transcript.map((entry) => entry.text)).toEqual(['original']);
    saveSession(editing);
    await snapshot();
    expect((await getSession(session.id))!.transcript.map((entry) => entry.text)).toEqual(['original', 'new edit']);
    warning.mockRestore();
  });

  it('validates dates and every numeric timestamp, and merge does not read the clock', async () => {
    createWorld('world');
    const state = await snapshot();
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER, Date.now() + 367 * 86400000]) {
      const copy = clone(state); copy.records.worlds[0].updatedAt = invalid;
      expect(() => adapter.parse(copy)).toThrow();
    }
    const badDate = clone(state); badDate.records.worlds[0].value.updatedAt = '9999-01-01';
    expect(() => adapter.parse(badDate)).toThrow();
    const before = clone(state);
    vi.spyOn(Date, 'now').mockImplementation(() => { throw new Error('clock read'); });
    expect(adapter.merge(state, state)).toEqual(before);
    expect(state).toEqual(before);
  });
});

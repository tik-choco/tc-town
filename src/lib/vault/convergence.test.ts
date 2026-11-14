import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ kv: new Map<string, Uint8Array>(), reply: null as null | Promise<string> }));
vi.mock('../mistClient', () => ({
  NODE_ID_STORAGE_KEY: 'test-node', subscribeEvent: () => () => {},
  getNode: async () => ({}), storage_add: async () => 'cid',
  storage_kv_get: async (key: string) => io.kv.get(key),
  storage_kv_set: async (key: string, bytes: Uint8Array) => { io.kv.set(key, bytes.slice()); },
  storage_kv_delete: async (key: string) => { io.kv.delete(key); },
}));
vi.mock('../llm', () => ({ requestChatCompletion: async () => io.reply ?? 'reply' }));
vi.mock('../emotionClassifier', () => ({ maybeClassifyEmotion: () => {} }));
vi.mock('../../vrm/stage', () => ({ createAvatarScene: vi.fn(), mountBustInPool: vi.fn() }));
vi.mock('../../vrm/loader', () => ({ loadVrmForAvatar: vi.fn(), disposeVrm: vi.fn() }));

// Execute the view's real effects and preserve their dependency/cleanup semantics.
const hooks = vi.hoisted(() => ({ slots: [] as any[], cursor: 0, pending: [] as Array<() => void>, dirty: false }));
vi.mock('preact/hooks', () => ({
  useState(initial: any) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { value: typeof initial === 'function' ? initial() : initial };
    return [hooks.slots[index].value, (next: any) => {
      const old = hooks.slots[index].value, value = typeof next === 'function' ? next(old) : next;
      if (!Object.is(old, value)) { hooks.slots[index].value = value; hooks.dirty = true; }
    }];
  },
  useRef(initial: any) { const index = hooks.cursor++; return hooks.slots[index] ??= { current: initial }; },
  useMemo(fn: () => any, dependencies: any[]) {
    const index = hooks.cursor++, old = hooks.slots[index];
    if (!old || dependencies.some((v, i) => !Object.is(v, old.dependencies[i]))) hooks.slots[index] = { dependencies, value: fn() };
    return hooks.slots[index].value;
  },
  useEffect(effect: () => void | (() => void), dependencies: any[]) {
    const index = hooks.cursor++, old = hooks.slots[index];
    if (!old || dependencies.some((v, i) => !Object.is(v, old.dependencies[i]))) hooks.pending.push(() => {
      old?.cleanup?.(); hooks.slots[index] = { dependencies, cleanup: effect() };
    });
  },
}));

import { createVaultAdapter } from './adapter';
import { createCharacter, listCharacters, saveCharacter } from '../characterStorage';
import { createSession, getSession, saveSession } from '../conversation';
import { CharacterAvatar } from '../../components/CharacterAvatar';
import { ChatView } from '../../views/ChatView';
import { deleteBlob, putBlob } from '../idbBlobStore';
import { TRANSCRIPT_EVENT_KEY } from './changeTracker';
import { createVault } from '@tik-choco/mistvault';

class MemoryStorage implements Storage {
  data = new Map<string, string>();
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
  constructor(type: string, options: { key?: string; newValue?: string } = {}) {
    super(type); this.key = options.key ?? null; this.newValue = options.newValue ?? null;
  }
}
function render(component: () => any) {
  let tree: any;
  for (let i = 0; i < 20; i++) {
    hooks.cursor = 0; hooks.dirty = false; tree = component();
    for (const effect of hooks.pending.splice(0)) effect();
    if (!hooks.dirty) return tree;
  }
  throw new Error('View did not settle');
}
async function settle(component: () => any) {
  for (let i = 0; i < 5; i++) {
    render(component);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return render(component);
}
function find(node: any, predicate: (node: any) => boolean): any {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  return predicate(node) ? node : find(node.props?.children, predicate);
}
beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('StorageEvent', TestStorageEvent);
  io.kv.clear(); io.reply = null;
  hooks.slots = []; hooks.pending = []; hooks.dirty = false;
});
afterEach(() => {
  for (const slot of hooks.slots) slot?.cleanup?.();
  hooks.slots = []; vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it('a mounted avatar displays a restored part when its bytes arrive', async () => {
  const adapter = createVaultAdapter();
  const character = createCharacter('Restored avatar');
  const key = 'source-' + character.id;
  await putBlob(key, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
  character.avatar = { kind: 'image', blobKey: key, mime: 'image/png' }; saveCharacter(character);
  const state = await adapter.snapshot();
  const [part] = adapter.parts!.list(state), bytes = await adapter.parts!.read(part.id);
  await deleteBlob(part.id); await deleteBlob(key);
  vi.stubGlobal('localStorage', new MemoryStorage());
  await adapter.apply(state);
  const renderAvatar = () => {
    const vnode: any = CharacterAvatar({ character: listCharacters()[0] });
    return vnode.type(vnode.props);
  };
  expect(find(await settle(renderAvatar), node => node.type === 'img')).toBeFalsy();
  await adapter.parts!.write(part.id, bytes!);
  expect(await adapter.parts!.has(part.id)).toBe(true);
  expect(find(await settle(renderAvatar), node => node.type === 'img'), 'attachment arrival must refresh the mounted image').toBeTruthy();
});

it('confirming a fresh-device link enables restoration', async () => {
  const code = 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const location = { href: 'https://example.test/town/#tc-vault=' + code };
  Object.assign(window, { location, history: { state: null, replaceState: (_state: unknown, _title: string, url: string) => { location.href = String(url); } } });
  const link = await import('./link');
  const controller = createVault({ adapter: createVaultAdapter(), transport: () => { throw new Error('No provider is needed for the activation assertion'); } });
  try {
    expect(controller.getView().mode).toBe('off');
    expect(link.hasPendingVaultLink()).toBe(true);
    expect(link.confirmPendingVaultLink(controller)).toBe(true);
    expect(controller.revealCode()).toBe(code);
    expect(controller.getView().mode, 'the confirmation must start fresh-device restoration').toBe('auto');
  } finally { controller.dispose(); }
});

it('another tab persisting an unrelated session does not discard an in-flight reply', async () => {
  const character = createCharacter('Responder');
  const session = createSession('active', [character.id]);
  await createVaultAdapter().snapshot();
  let tree = await settle(ChatView);
  const room = find(tree, node => node.props?.engine && node.props?.state);
  expect(room).toBeTruthy();
  await room.props.engine.requestReply(character.id);
  await createVaultAdapter().snapshot();
  expect((await getSession(session.id))!.transcript.map(entry => entry.text)).toContain('reply');
  let finish!: (value: string) => void;
  io.reply = new Promise(resolve => { finish = resolve; });
  const generating = room.props.engine.requestReply(character.id);
  await settle(ChatView);
  // Persist a different conversation, then deliver its cross-tab completion event.
  createSession('unrelated session');
  await createVaultAdapter().snapshot();
  window.dispatchEvent(new TestStorageEvent('storage', { key: 'tc-town:conversations', newValue: localStorage.getItem('tc-town:conversations')! }));
  window.dispatchEvent(new TestStorageEvent('storage', { key: TRANSCRIPT_EVENT_KEY, newValue: localStorage.getItem(TRANSCRIPT_EVENT_KEY)! }));
  await settle(ChatView);
  finish('A completed reply'); await generating;
  await createVaultAdapter().snapshot();
  expect((await getSession(session.id))!.transcript.map(entry => entry.text), 'the active response must survive unrelated storage events').toContain('A completed reply');
});

it('refreshes the active transcript after another tab changes that session', async () => {
  const session = createSession('active');
  await createVaultAdapter().snapshot();
  const initial = find(await settle(ChatView), node => node.props?.engine && node.props?.state);
  const saved = (await getSession(session.id))!;
  saved.transcript.push({ id: 'remote-entry', speakerId: 'user', text: 'Updated in another tab', timestamp: Date.now() });
  saveSession(saved);
  await createVaultAdapter().snapshot();
  window.dispatchEvent(new TestStorageEvent('storage', { key: TRANSCRIPT_EVENT_KEY, newValue: localStorage.getItem(TRANSCRIPT_EVENT_KEY)! }));
  const room = find(await settle(ChatView), node => node.props?.engine && node.props?.state);
  expect(room.props.engine).not.toBe(initial.props.engine);
  expect(room.props.state.session.transcript.map((entry: { text: string }) => entry.text)).toContain('Updated in another tab');
});

it('does not initialize transport or snapshot data while the vault is off', async () => {
  const adapter = createVaultAdapter();
  const snapshot = vi.spyOn(adapter, 'snapshot');
  const transport = vi.fn(() => { throw new Error('Unexpected transport initialization'); });
  const controller = createVault({ adapter, transport });
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.getView().mode).toBe('off');
    expect(transport).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  } finally { controller.dispose(); }
});

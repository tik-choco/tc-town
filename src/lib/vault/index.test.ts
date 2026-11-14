import { expect, it, vi } from 'vitest';

type TransportOptions = {
  createNode: () => unknown;
  storageAdd: (name: string, bytes: Uint8Array) => Promise<string>;
  storageGet: (cid: string) => Promise<Uint8Array>;
};

const mocks = vi.hoisted(() => ({
  vaultOptions: undefined as undefined | { transport: () => unknown },
  transportOptions: undefined as undefined | TransportOptions,
  getNode: vi.fn(),
  localNodeId: vi.fn(() => 'shared-node'),
  nodeScope: vi.fn(() => ({})),
  storageAdd: vi.fn(async () => 'cid'),
  storageGet: vi.fn(async () => new Uint8Array([7])),
}));

vi.mock('@tik-choco/mistvault', () => ({
  createVault: (options: { transport: () => unknown }) => { mocks.vaultOptions = options; return {}; },
  createMistVaultTransport: (options: TransportOptions) => { mocks.transportOptions = options; return {}; },
}));
vi.mock('../network', () => ({ nodeScope: mocks.nodeScope }));
vi.mock('../mistClient', () => ({
  getNode: mocks.getNode,
  localNodeId: mocks.localNodeId,
  storage_add: mocks.storageAdd,
  storage_get: mocks.storageGet,
}));
vi.mock('./adapter', () => ({ createVaultAdapter: () => ({}) }));

import './index';

it('creates fresh shared-node handles lazily and initializes storage before use', async () => {
  expect(mocks.nodeScope).not.toHaveBeenCalled();
  expect(mocks.localNodeId).not.toHaveBeenCalled();
  expect(mocks.getNode).not.toHaveBeenCalled();

  mocks.vaultOptions!.transport();
  const transport = mocks.transportOptions!;
  expect(transport.createNode()).not.toBe(transport.createNode());
  expect(mocks.nodeScope).toHaveBeenCalledTimes(2);
  expect(mocks.nodeScope).toHaveBeenCalledWith('shared-node');

  let ready!: () => void;
  mocks.getNode.mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve; }));
  const bytes = new Uint8Array([1, 2]);
  const upload = transport.storageAdd('checkpoint', bytes);
  expect(mocks.storageAdd).not.toHaveBeenCalled();
  ready();
  expect(await upload).toBe('cid');
  expect(mocks.storageAdd).toHaveBeenCalledWith('checkpoint', bytes);

  mocks.getNode.mockResolvedValueOnce({});
  expect(await transport.storageGet('cid')).toEqual(new Uint8Array([7]));
  expect(mocks.getNode).toHaveBeenCalledTimes(2);
  expect(mocks.storageGet).toHaveBeenCalledWith('cid');
});

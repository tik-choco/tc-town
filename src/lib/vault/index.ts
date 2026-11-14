import { createMistVaultTransport, createVault } from '@tik-choco/mistvault';
import { getNode, localNodeId, storage_add, storage_get } from '../mistClient';
import { nodeScope } from '../network';
import { createVaultAdapter } from './adapter';

export const vault = createVault({
  adapter: createVaultAdapter(),
  transport: () => createMistVaultTransport({
    createNode: () => nodeScope(localNodeId()),
    async storageAdd(name, bytes) {
      await getNode();
      return storage_add(name, bytes);
    },
    async storageGet(cid) {
      await getNode();
      return storage_get(cid);
    },
  }),
});

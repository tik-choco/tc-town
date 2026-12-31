// mistai owns the AI Network's services; the node and its rooms are mistseed's (see mistClient.ts).
import { createRoomConsumers, createSharedNodeScope, MESSAGES_JA, formatMistaiError, type MistNodeLike } from '@tik-choco/mistai';
import { getNode, openRoom, NODE_ID_STORAGE_KEY, type MistNode, type OpenRoom } from './mistClient';

export const nodeScope = createSharedNodeScope(() => {
  let node: MistNode;
  let handler: Parameters<MistNodeLike['onEvent']>[0] | undefined;
  const opened = new Map<string, OpenRoom>();
  async function join(room: string): Promise<void> {
    if (opened.has(room)) return;
    const membership = openRoom(room, (type, from, payload) => handler?.(type, from, payload, room));
    opened.set(room, membership);
    try {
      await membership.ready;
    } catch (error) {
      if (opened.get(room) === membership) opened.delete(room);
      throw error;
    }
  }
  return {
    async init() { node = await getNode(); },
    onEvent(next) { handler = next; },
    joinRoom: join,
    joinRoomAsync: join,
    leaveRoom(room) {
      if (!room) return;
      opened.get(room)?.close();
      opened.delete(room);
    },
    sendMessage(to, payload, delivery, room) { node.sendMessage(to, payload, delivery, room); },
  } satisfies MistNodeLike;
});
export const rooms = createRoomConsumers(nodeScope, { nodeIdStorageKey: NODE_ID_STORAGE_KEY, requestTimeoutMs: 120_000, providerWaitTimeoutMs: 30_000, retry: true });
export function localizeNetworkError(error: unknown, fallback: string): string {
  return formatMistaiError(error, MESSAGES_JA, fallback);
}

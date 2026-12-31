// tc-town's entry to the page's one mistlib node. @tik-choco/mistseed/node owns
// the node, its event callback and room membership; this module adds the saved
// node id, this family's signaling config and openRoom(). Everything that needs
// the network (the catalog, the AI Network and the Vault) goes through here, so
// don't create a MistNode or call the node's onEvent/joinRoom/leaveRoom elsewhere.

import {
  EVENT_RAW,
  DELIVERY_RELIABLE,
  storage_add,
  storage_get,
  storage_kv_set,
  storage_kv_get,
  storage_kv_delete,
} from "@tik-choco/mistlib-web";
import {
  acquireExtraRoom,
  configureNode,
  currentNodeId,
  ensureNode,
  subscribeRoom,
  type ExtraRoomNode,
  type RoomEventHandler,
  type RoomLease,
} from "@tik-choco/mistseed/node";
import { mistSignalingConfig } from "./mistSignaling";

export {
  EVENT_RAW,
  DELIVERY_RELIABLE,
  storage_add,
  storage_get,
  storage_kv_set,
  storage_kv_get,
  storage_kv_delete,
};

// Persistent id for this participant's mist node, also handed to
// @tik-choco/mistai (see network.ts). Existing browsers already have a value
// here, and peers know them by it, so the name must not change.
export const NODE_ID_STORAGE_KEY = "tc-town-mistai-node-id-v1";

export type MistNode = Awaited<ReturnType<typeof ensureNode>>;

configureNode({
  app: "tc-town",
  nodeIdKey: NODE_ID_STORAGE_KEY,
  // mistseed's own default is the "nostr_auto" mode, which mistlib 0.7.1 doesn't have.
  config: mistSignalingConfig(),
});

/** This browser's node id. It is kept in localStorage; mistseed only reads sessionStorage. */
export function localNodeId(): string {
  let id = localStorage.getItem(NODE_ID_STORAGE_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(NODE_ID_STORAGE_KEY, id);
  }
  try {
    // Without this mistseed would make up a new id for every tab.
    sessionStorage.setItem(NODE_ID_STORAGE_KEY, id);
  } catch {
    /* storage unavailable: mistseed's id is used for this page */
  }
  return currentNodeId();
}

export async function getNode(): Promise<MistNode> {
  localNodeId();
  return ensureNode();
}

/** What openRoom() tracks per node, on top of mistseed's reference counts. */
interface NodeRooms {
  leases: ExtraRoomNode;
  openCount: Map<string, number>;
  /** Rejects the join in progress, which makes mistseed leave the room. */
  cancelJoin: Map<string, () => void>;
  /** Settles once a cancelled join has been cleaned up and the room can be joined again. */
  leaving: Map<string, Promise<void>>;
}

const roomsByNode = new WeakMap<MistNode, NodeRooms>();

function roomsOf(node: MistNode): NodeRooms {
  const existing = roomsByNode.get(node);
  if (existing) return existing;
  const cancelJoin: NodeRooms["cancelJoin"] = new Map();
  const leases: ExtraRoomNode = {
    joinRoom: (room) => node.joinRoom(room),
    joinRoomAsync: (room) =>
      new Promise<void>((resolve, reject) => {
        cancelJoin.set(room, () => reject(new Error("The room was closed before joining finished")));
        node.joinRoomAsync(room).then(resolve, reject);
      }).finally(() => cancelJoin.delete(room)),
    isRoomJoined: (room) => node.isRoomJoined(room),
    leaveRoom: (room) => {
      try {
        node.leaveRoom(room);
      } catch (error) {
        // mistlib throws for a room that never finished joining. mistseed
        // leaves after a failed join, so throwing would hide the join error.
        console.debug("mist: could not leave room", room, error);
      }
    },
  };
  const rooms: NodeRooms = { leases, openCount: new Map(), cancelJoin, leaving: new Map() };
  roomsByNode.set(node, rooms);
  return rooms;
}

export interface OpenRoom {
  /** Resolves with the node once the room is usable; rejects if joining fails. */
  ready: Promise<MistNode>;
  /** Stops the handler and gives up this caller's share of the room. */
  close(): void;
}

/**
 * Joins `roomId` and passes only that room's events to `handler`. Several
 * callers may open the same room; it is left when the last one closes, even if
 * the join never settled, so the next openRoom() makes a fresh attempt.
 */
export function openRoom(roomId: string, handler: RoomEventHandler): OpenRoom {
  let closed = false;
  let release: (() => void) | undefined;

  function close() {
    if (closed) return;
    closed = true;
    release?.();
  }

  function acquire(rooms: NodeRooms): RoomLease {
    const unsubscribe = subscribeRoom(roomId, handler);
    let lease: RoomLease;
    try {
      lease = acquireExtraRoom(rooms.leases, roomId);
    } catch (error) {
      unsubscribe();
      throw error;
    }
    rooms.openCount.set(roomId, (rooms.openCount.get(roomId) ?? 0) + 1);
    release = () => {
      unsubscribe();
      lease.release();
      const remaining = (rooms.openCount.get(roomId) ?? 1) - 1;
      if (remaining > 0) {
        rooms.openCount.set(roomId, remaining);
        return;
      }
      rooms.openCount.delete(roomId);
      const cancel = rooms.cancelJoin.get(roomId);
      if (!cancel || !lease.ready) return;
      const done = () => { rooms.leaving.delete(roomId); };
      rooms.leaving.set(roomId, lease.ready.then(done, done));
      cancel();
    };
    return lease;
  }

  const ready = (async () => {
    const node = await getNode();
    const rooms = roomsOf(node);
    while (!closed && rooms.leaving.has(roomId)) await rooms.leaving.get(roomId);
    if (closed) return node;
    try {
      await acquire(rooms).ready;
    } catch (error) {
      close();
      throw error;
    }
    return node;
  })();

  return { ready, close };
}

export function decodeRawPayload(payload: unknown): unknown | null {
  try {
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload as ArrayBuffer);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function isRawEvent(eventType: number): boolean {
  return eventType === EVENT_RAW;
}

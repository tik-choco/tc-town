// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

type Handler = (type: number, from: string, payload: unknown, room: string) => void;
const engine = vi.hoisted(() => ({
  created: [] as { id: string; config: { signaling: { mode: string } } }[],
  join: vi.fn<(room: string) => Promise<void>>(),
  leave: vi.fn<(room: string) => void>(),
  emit: undefined as Handler | undefined,
}));
vi.mock("@tik-choco/mistlib-web", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistlib-web")>(),
  MistNode: class {
    initialized = false;
    constructor(id: string, config: { signaling: { mode: string } }) { engine.created.push({ id, config }); }
    async init() { this.initialized = true; }
    setConfig = () => true;
    onEvent(handler: Handler) { engine.emit = handler; }
    isRoomJoined = () => false;
    joinRoomAsync = engine.join;
    leaveRoom = engine.leave;
  },
}));

let client: typeof import("./mistClient");
beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  engine.created.length = 0;
  engine.join.mockReset().mockResolvedValue(undefined);
  engine.leave.mockReset();
  vi.resetModules();
  client = await import("./mistClient");
});

it("starts one node with the id saved before mistseed, whatever this tab's session holds", async () => {
  localStorage.setItem("tc-town-mistai-node-id-v1", "saved-id");
  sessionStorage.setItem("tc-town-mistai-node-id-v1", "other-id");
  const [first, second] = await Promise.all([client.getNode(), client.getNode()]);
  expect(first).toBe(second);
  expect(engine.created).toMatchObject([{ id: "saved-id", config: { signaling: { mode: "nostr" } } }]);
  expect(client.localNodeId()).toBe("saved-id");
  expect(localStorage.getItem("tc-town-mistai-node-id-v1")).toBe("saved-id");
});

it("saves a new id for later visits when there is none", async () => {
  await client.getNode();
  expect(engine.created[0].id).toBeTruthy();
  expect(localStorage.getItem("tc-town-mistai-node-id-v1")).toBe(engine.created[0].id);
});

it("joins a shared room once, keeps rooms apart, and leaves with the last user", async () => {
  const [one, two, other] = [vi.fn(), vi.fn(), vi.fn()];
  const first = client.openRoom("a", one);
  const second = client.openRoom("a", two);
  const third = client.openRoom("b", other);
  await Promise.all([first.ready, second.ready, third.ready]);
  expect(engine.join.mock.calls).toEqual([["a"], ["b"]]);

  engine.emit!(client.EVENT_RAW, "peer", "hello", "a");
  expect(one).toHaveBeenCalledExactlyOnceWith(client.EVENT_RAW, "peer", "hello");
  expect(two).toHaveBeenCalledTimes(1);
  expect(other).not.toHaveBeenCalled();

  first.close();
  first.close();
  engine.emit!(client.EVENT_RAW, "peer", "again", "a");
  expect(one).toHaveBeenCalledTimes(1);
  expect(two).toHaveBeenCalledTimes(2);
  expect(engine.leave).not.toHaveBeenCalled();
  second.close();
  expect(engine.leave.mock.calls).toEqual([["a"]]);
});

it("reports why joining failed even if leaving throws, and can join again", async () => {
  engine.join.mockRejectedValueOnce(new Error("no relay"));
  engine.leave.mockImplementationOnce(() => { throw new Error("room not joined"); });
  await expect(client.openRoom("a", vi.fn()).ready).rejects.toThrow("no relay");
  await client.openRoom("a", vi.fn()).ready;
  expect(engine.join).toHaveBeenCalledTimes(2);
});

it("drops a join that never settles only when nobody is waiting for it", async () => {
  engine.join.mockReturnValueOnce(new Promise(() => {}));
  const first = client.openRoom("a", vi.fn());
  const second = client.openRoom("a", vi.fn());
  const results = Promise.allSettled([first.ready, second.ready]);
  await vi.waitFor(() => expect(engine.join).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve));
  first.close();
  await new Promise((resolve) => setTimeout(resolve));
  expect(engine.leave).not.toHaveBeenCalled();

  second.close();
  await client.openRoom("a", vi.fn()).ready;
  expect(engine.leave).toHaveBeenCalledTimes(1);
  expect(engine.join).toHaveBeenCalledTimes(2);
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
});

it("doesn't join a room closed before the node was ready", async () => {
  const room = client.openRoom("a", vi.fn());
  room.close();
  await room.ready;
  expect(engine.join).not.toHaveBeenCalled();
});

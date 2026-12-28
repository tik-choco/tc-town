// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { disconnectCatalog, publishCharacter, unpublishCharacter } from "./catalog";
import { getCatalogEntry, getPublishState, loadCatalogWireLog, upsertCatalogEntry, upsertPublishState } from "./catalogStore";
import { createCharacter, deleteCharacter } from "./characterStorage";
import { getNode, storage_add } from "./mistClient";

vi.mock("./mistClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("./mistClient")>(),
  getNode: vi.fn(),
  storage_add: vi.fn(),
  subscribeEvent: vi.fn(() => () => {}),
}));

const joinRoomAsync = vi.fn<() => Promise<void>>();
const sendMessage = vi.fn();
const sentTypes = () => sendMessage.mock.calls.map(([, wire]) => wire.type);

beforeEach(() => {
  localStorage.clear();
  joinRoomAsync.mockReset().mockResolvedValue(undefined);
  sendMessage.mockReset();
  vi.mocked(storage_add).mockReset().mockResolvedValue("dummy-cid");
  vi.mocked(getNode, { partial: true }).mockResolvedValue({ joinRoomAsync, leaveRoom: vi.fn(), sendMessage });
});

afterEach(() => {
  disconnectCatalog();
  vi.useRealTimers();
});

function sharePublicly(): string {
  const { id } = createCharacter("Nora");
  upsertPublishState({ characterId: id, visibility: "public", cid: "dummy-cid", publishedAt: 1, updatedAt: 1 });
  return id;
}

it("stays shared when the room can't be joined, and sends the removal on retry", async () => {
  const id = sharePublicly();
  joinRoomAsync.mockRejectedValueOnce(new Error("offline"));
  await expect(unpublishCharacter(id)).rejects.toThrow("offline");
  expect(getPublishState(id)?.visibility).toBe("public");
  expect(sendMessage).not.toHaveBeenCalled();

  await unpublishCharacter(id);
  expect(sentTypes()).toEqual(["tc-town:catalog-remove"]);
  expect(getPublishState(id)).toBeNull();
});

it("stays shared when sending the removal fails", async () => {
  const id = sharePublicly();
  sendMessage.mockImplementationOnce(() => { throw new Error("send failed"); });
  await expect(unpublishCharacter(id)).rejects.toThrow("send failed");
  expect(getPublishState(id)?.visibility).toBe("public");
  expect(loadCatalogWireLog()).toEqual([]);
});

it("gives up on a connection that never settles and can be retried", async () => {
  const id = sharePublicly();
  vi.useFakeTimers();
  joinRoomAsync.mockReturnValueOnce(new Promise(() => {}));
  const attempt = expect(unpublishCharacter(id)).rejects.toThrow("timed out");
  await vi.waitFor(() => expect(joinRoomAsync).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(15_000);
  await attempt;
  expect(getPublishState(id)?.visibility).toBe("public");

  await unpublishCharacter(id);
  expect(sentTypes()).toEqual(["tc-town:catalog-remove"]);
  expect(getPublishState(id)).toBeNull();
});

it("withdraws the public entry of a character that was later made link-only", async () => {
  const { id } = createCharacter("Nora");
  await publishCharacter(id, "public");
  await publishCharacter(id, "unlisted");
  await unpublishCharacter(id);
  expect(sentTypes()).toEqual(["tc-town:catalog-entry", "tc-town:catalog-remove"]);
  expect(getCatalogEntry(id)).toBeNull();
  expect(getPublishState(id)).toBeNull();
});

it("sends nothing for a link-only character, even if someone else listed the same id", async () => {
  const { id } = createCharacter("Nora");
  await publishCharacter(id, "unlisted");
  upsertCatalogEntry({ entryId: id, name: "Nora", summary: "", hasVrm: false, cid: "other", fromId: "did:key:dummy",
    fromName: "", publishedAt: 1, updatedAt: 1, receivedAt: 1 });
  await unpublishCharacter(id);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(getCatalogEntry(id)).toBeTruthy();
  expect(getPublishState(id)).toBeNull();
});

it.each(["public", "unlisted"] as const)("doesn't share again when a slower %s publish finishes after the delete", async (visibility) => {
  const id = sharePublicly();
  let uploaded!: (cid: string) => void;
  vi.mocked(storage_add).mockReturnValueOnce(new Promise((resolve) => { uploaded = resolve; }));
  const publishing = expect(publishCharacter(id, visibility)).rejects.toThrow("sharing was stopped");
  await vi.waitFor(() => expect(storage_add).toHaveBeenCalled());
  await unpublishCharacter(id);
  deleteCharacter(id);
  uploaded("late-cid");
  await publishing;
  expect(getPublishState(id)).toBeNull();
  expect(sentTypes()).toEqual(["tc-town:catalog-remove"]);
});

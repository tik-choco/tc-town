// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { disconnectCatalog, publishCharacter, unpublishCharacter } from "./catalog";
import { getCatalogEntry, getPublishState, loadCatalogWireLog, upsertCatalogEntry, upsertPublishState } from "./catalogStore";
import { createCharacter, deleteCharacter, saveCharacter } from "./characterStorage";
import { ensureNode } from "@tik-choco/mistseed/node";
import { storage_add } from "./mistClient";
import { verifyWire } from "./wireSign";

vi.mock("@tik-choco/mistseed/node", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistseed/node")>(),
  ensureNode: vi.fn(),
  subscribeRoom: vi.fn(() => () => {}),
}));
vi.mock("./mistClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("./mistClient")>(),
  storage_add: vi.fn(),
}));

const joinRoomAsync = vi.fn<() => Promise<void>>();
const sendMessage = vi.fn();
const sentTypes = () => sendMessage.mock.calls.map(([, wire]) => wire.type);

beforeEach(() => {
  localStorage.clear();
  joinRoomAsync.mockReset().mockResolvedValue(undefined);
  sendMessage.mockReset();
  vi.mocked(storage_add).mockReset().mockResolvedValue("dummy-cid");
  vi.mocked(ensureNode, { partial: true }).mockResolvedValue({ isRoomJoined: () => false, joinRoomAsync, leaveRoom: vi.fn(), sendMessage });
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

it("withdraws the leftover public entry of a character made link-only by an older version", async () => {
  const { id } = createCharacter("Nora");
  const state = await publishCharacter(id, "public");
  upsertPublishState({ ...state, visibility: "unlisted" });
  await unpublishCharacter(id);
  expect(sentTypes()).toEqual(["tc-town:catalog-entry", "tc-town:catalog-remove"]);
  expect(getCatalogEntry(id)).toBeNull();
  expect(getPublishState(id)).toBeNull();
});

it("sends a signed removal when a public character is made link-only, and keeps the link", async () => {
  const { id } = createCharacter("Nora");
  await publishCharacter(id, "public");
  expect(getCatalogEntry(id)).toBeTruthy();
  vi.mocked(storage_add).mockResolvedValue("link-cid");
  const state = await publishCharacter(id, "unlisted");

  expect(sentTypes()).toEqual(["tc-town:catalog-entry", "tc-town:catalog-remove"]);
  const [entry, removal] = sendMessage.mock.calls.map(([, wire]) => wire);
  expect(removal).toMatchObject({ entryId: id, fromId: entry.fromId });
  expect(await verifyWire(removal)).toBe(true);
  expect(loadCatalogWireLog()).toEqual([removal]);
  expect(getCatalogEntry(id)).toBeNull();
  expect(state).toMatchObject({ visibility: "unlisted", cid: "link-cid" });
  expect(getPublishState(id)).toMatchObject({ visibility: "unlisted", cid: "link-cid" });

  // Already withdrawn: later updates and stopping the link stay silent.
  await publishCharacter(id, "unlisted");
  await unpublishCharacter(id);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it.each(["join", "send"] as const)("stays public when making it link-only fails to %s, and can be retried", async (step) => {
  const { id } = createCharacter("Nora");
  await publishCharacter(id, "public");
  const before = { state: getPublishState(id), entry: getCatalogEntry(id), log: loadCatalogWireLog() };
  sendMessage.mockClear();
  if (step === "join") {
    disconnectCatalog();
    joinRoomAsync.mockRejectedValueOnce(new Error("offline"));
  } else {
    sendMessage.mockImplementationOnce(() => { throw new Error("offline"); });
  }
  vi.mocked(storage_add).mockResolvedValue("link-cid");
  await expect(publishCharacter(id, "unlisted")).rejects.toThrow("offline");
  expect({ state: getPublishState(id), entry: getCatalogEntry(id), log: loadCatalogWireLog() }).toEqual(before);

  sendMessage.mockClear();
  await publishCharacter(id, "unlisted");
  expect(sentTypes()).toEqual(["tc-town:catalog-remove"]);
  expect(getCatalogEntry(id)).toBeNull();
  expect(getPublishState(id)).toMatchObject({ visibility: "unlisted", cid: "link-cid" });
});

it("doesn't list it again when a slower public publish finishes after the switch to link-only", async () => {
  const id = sharePublicly();
  let uploaded!: (cid: string) => void;
  vi.mocked(storage_add).mockReturnValueOnce(new Promise((resolve) => { uploaded = resolve; }));
  const publishing = expect(publishCharacter(id, "public")).rejects.toThrow("changed while publishing");
  await vi.waitFor(() => expect(storage_add).toHaveBeenCalledTimes(1));
  await publishCharacter(id, "unlisted");
  uploaded("late-cid");
  await publishing;
  expect(getPublishState(id)).toMatchObject({ visibility: "unlisted", cid: "dummy-cid" });
  expect(sentTypes()).toEqual(["tc-town:catalog-remove"]);
});

it("republishes an edit made just before the switch as link-only", async () => {
  const character = createCharacter("Nora");
  await publishCharacter(character.id, "public");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  saveCharacter({ ...character, sheet: { ...character.sheet, summary: "edited" } });
  await publishCharacter(character.id, "unlisted");
  vi.mocked(storage_add).mockClear();
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(storage_add).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(100);
  expect(getPublishState(character.id)?.visibility).toBe("unlisted");
  expect(sentTypes()).toEqual(["tc-town:catalog-entry", "tc-town:catalog-remove"]);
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

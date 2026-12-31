// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectCatalog, disconnectCatalog, publishCharacter, unpublishCharacter } from "./catalog";
import { getPublishState, upsertPublishState } from "./catalogStore";
import { createCharacter, saveCharacter } from "./characterStorage";
import { CATALOG_ROOM_ID } from "./catalogTypes";
import { ensureNode } from "@tik-choco/mistseed/node";
import { storage_add } from "./mistClient";

vi.mock("@tik-choco/mistseed/node", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistseed/node")>(),
  ensureNode: vi.fn(),
  subscribeRoom: vi.fn(() => () => {}),
}));
vi.mock("./mistClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("./mistClient")>(),
  storage_add: vi.fn(),
}));

const sendMessage = vi.fn();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("tc-town-did-identity-v1", "{broken");
  vi.mocked(ensureNode, { partial: true }).mockResolvedValue({
    isRoomJoined: () => false, joinRoomAsync: vi.fn().mockResolvedValue(undefined), leaveRoom: vi.fn(), sendMessage,
  });
});

afterEach(() => {
  disconnectCatalog();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("changes no publish state when the DID can't be read", async () => {
  const character = createCharacter("Nora");
  saveCharacter(character);
  await expect(publishCharacter(character.id, "public")).rejects.toThrow("unreadable");
  expect(getPublishState(character.id)).toBeNull();
  expect(storage_add).not.toHaveBeenCalled();

  upsertPublishState({ characterId: character.id, visibility: "public", cid: "cid", publishedAt: 1, updatedAt: 1 });
  await expect(unpublishCharacter(character.id)).rejects.toThrow("unreadable");
  expect(getPublishState(character.id)?.visibility).toBe("public");
  expect(sendMessage).not.toHaveBeenCalled();
});

it("still requests the directory when the DID can't be read", async () => {
  vi.useFakeTimers();
  await connectCatalog();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sendMessage).toHaveBeenCalledWith(
    null, expect.objectContaining({ type: "tc-town:catalog-history-request" }), expect.anything(), CATALOG_ROOM_ID,
  );
});

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogEntry, CatalogPayloadV1 } from "./catalogTypes";
import { emptyCharacterSheet, DEFAULT_LLM_PROFILE_ID } from "../types";
import { preparePlazaActors } from "./plaza";
import { hideAuthor, unhideAuthor } from "./plazaHiddenAuthors";
import { fetchCatalogPayload, fetchCatalogVrmBytes, listCatalogEntries } from "./catalog";
import { checksumOf, importVrmFile, listVrmModels } from "../vrm/library";
import { getTransientVrmBytes, isTransientVrmKey } from "../vrm/transientCache";

vi.mock("./catalog", () => ({
  listCatalogEntries: vi.fn(),
  fetchCatalogPayload: vi.fn(),
  fetchCatalogVrmBytes: vi.fn(),
}));
vi.mock("../vrm/library", () => ({
  listVrmModels: vi.fn(),
  importVrmFile: vi.fn(),
  checksumOf: vi.fn(),
}));
vi.mock("../crypto/didIdentity", () => ({ ensureDidIdentity: async () => ({ did: "did:me" }) }));
vi.mock("./characterStorage", () => ({
  listCharacters: () => [],
  coerceCharacter: (value: { id: string; sheet: unknown }) => ({ id: value.id, sheet: value.sheet }),
  toPersonaPrompt: () => "persona",
}));
vi.mock("./llm", () => ({ requestChatCompletion: vi.fn() }));
vi.mock("./emotionClassifier", () => ({ maybeClassifyEmotion: vi.fn() }));

function entry(entryId: string, fromId: string): CatalogEntry {
  return {
    entryId,
    name: entryId,
    summary: "",
    hasVrm: true,
    cid: `cid-${entryId}`,
    fromId,
    fromName: fromId,
    publishedAt: 1,
    updatedAt: 1,
    receivedAt: 1,
  };
}

const VRM_BYTES = new Uint8Array([1, 2, 3, 4]);

function vrmPayload(entryId: string): CatalogPayloadV1 {
  return {
    app: "tc-town",
    kind: "catalog-character",
    version: 1,
    character: {
      id: entryId,
      sheet: emptyCharacterSheet(entryId),
      createdAt: "",
      updatedAt: "",
      llmProfileId: DEFAULT_LLM_PROFILE_ID,
      avatar: { kind: "vrm", checksum: "declared-checksum", fileName: "a.vrm" },
    },
    world: null,
    vrmCid: `vrm-${entryId}`,
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  vi.mocked(listVrmModels).mockResolvedValue([]);
  vi.mocked(checksumOf).mockResolvedValue("actual-checksum");
  vi.mocked(fetchCatalogVrmBytes).mockResolvedValue(VRM_BYTES);
  vi.mocked(fetchCatalogPayload).mockImplementation(async (cid) =>
    vrmPayload(cid.replace("cid-", "")),
  );
});

describe("showing other people's characters on the plaza stage", () => {
  it("keeps a fetched VRM in memory and never saves it to the library or Vault", async () => {
    vi.mocked(listCatalogEntries).mockReturnValue([entry("e1", "did:a")]);

    const actors = await preparePlazaActors(4);

    expect(actors).toHaveLength(1);
    const avatar = actors[0].avatar;
    expect(avatar && "kind" in avatar && avatar.kind === "vrm").toBe(true);
    if (!avatar || !("kind" in avatar) || avatar.kind !== "vrm") return;
    // Resolvable only from the in-memory cache, keyed by the bytes' real checksum.
    expect(isTransientVrmKey(avatar.blobKey)).toBe(true);
    expect(avatar.checksum).toBe("actual-checksum");
    expect(getTransientVrmBytes(avatar)).toBe(VRM_BYTES);
    expect(importVrmFile).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("reuses a model already saved on this device without writing anything", async () => {
    vi.mocked(listCatalogEntries).mockReturnValue([entry("e1", "did:a")]);
    vi.mocked(listVrmModels).mockResolvedValue([
      { id: "file-1", name: "a.vrm", checksum: "declared-checksum", size: 1, createdAt: "", updatedAt: "" },
    ]);

    const actors = await preparePlazaActors(4);

    expect(actors[0].avatar).toMatchObject({ kind: "vrm", blobKey: "file-1" });
    expect(fetchCatalogVrmBytes).not.toHaveBeenCalled();
    expect(importVrmFile).not.toHaveBeenCalled();
  });
});

describe("hidden authors on the plaza stage", () => {
  it("does not fetch the payload or VRM of a hidden author", async () => {
    vi.mocked(listCatalogEntries).mockReturnValue([entry("e1", "did:a"), entry("e2", "did:b")]);
    hideAuthor("did:b", "Bob");

    const actors = await preparePlazaActors(4);

    expect(actors.map((a) => a.entry?.fromId)).toEqual(["did:a"]);
    expect(vi.mocked(fetchCatalogPayload).mock.calls.map(([cid]) => cid)).toEqual(["cid-e1"]);
    expect(vi.mocked(fetchCatalogVrmBytes).mock.calls.map(([cid]) => cid)).toEqual(["vrm-e1"]);
  });

  it("fetches nothing when every author is hidden, and again once one is unhidden", async () => {
    vi.mocked(listCatalogEntries).mockReturnValue([entry("e1", "did:a")]);
    hideAuthor("did:a");

    expect(await preparePlazaActors(4)).toEqual([]);
    expect(fetchCatalogPayload).not.toHaveBeenCalled();

    unhideAuthor("did:a");
    expect(await preparePlazaActors(4)).toHaveLength(1);
    expect(fetchCatalogPayload).toHaveBeenCalledTimes(1);
  });

  it("skips the VRM when its author is hidden while the payload is loading", async () => {
    vi.mocked(listCatalogEntries).mockReturnValue([entry("e1", "did:a")]);
    vi.mocked(fetchCatalogPayload).mockImplementationOnce(async () => {
      hideAuthor("did:a", "Alice");
      return vrmPayload("e1");
    });

    expect(await preparePlazaActors()).toEqual([]);
    expect(fetchCatalogVrmBytes).not.toHaveBeenCalled();
  });
});

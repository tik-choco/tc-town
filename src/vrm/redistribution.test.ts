// @vitest-environment happy-dom
import { Blob as NodeBlob } from "node:buffer";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectCatalog, disconnectCatalog, fetchAndImportCatalogCid, importCatalogVrmModel, publishCharacter } from "../lib/catalog";
import { appendCatalogWireLog, getCatalogEntry, upsertCatalogEntry } from "../lib/catalogStore";
import { CATALOG_ROOM_ID, type CatalogEntryWire } from "../lib/catalogTypes";
import { createCharacter, getCharacter, saveCharacter } from "../lib/characterStorage";
import { ensureNode, subscribeRoom } from "@tik-choco/mistseed/node";
import { DELIVERY_RELIABLE, EVENT_RAW, storage_add, storage_get } from "../lib/mistClient";
import { preparePlazaActors } from "../lib/plaza";
import { buildCharacterExportFile } from "../lib/exportImport";
import { createVaultAdapter } from "../lib/vault/adapter";
import { importVrmFile, listVrmModels } from "./library";
import { evaluateGltfRedistribution, evaluateVrmRedistribution, readGlbJson } from "./redistribution";

vi.mock("@tik-choco/mistseed/node", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistseed/node")>(),
  ensureNode: vi.fn(),
  subscribeRoom: vi.fn(() => () => {}),
}));
vi.mock("../lib/mistClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/mistClient")>(),
  storage_add: vi.fn(),
  storage_get: vi.fn(),
}));
vi.mock("../crypto/didIdentity", () => ({ ensureDidIdentity: async () => ({ did: "local-author" }) }));
vi.mock("../lib/wireSign", () => ({ signWireFields: async () => "signature" }));

/** Builds a minimal GLB container whose JSON chunk is `json`. */
function glb(json: unknown): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const padded = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  padded.set(text);
  const out = new Uint8Array(20 + padded.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // glTF
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, padded.length, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(padded, 20);
  return out;
}

const vrm0 = (meta: Record<string, unknown>) => glb({ asset: { version: "2.0" }, extensions: { VRM: { meta } } });
const vrm1 = (meta: Record<string, unknown>) =>
  glb({ asset: { version: "2.0" }, extensions: { VRMC_vrm: { specVersion: "1.0", meta } } });

describe("evaluateVrmRedistribution", () => {
  describe("VRM 1.0", () => {
    it("allows when allowRedistribution is true", () => {
      expect(evaluateVrmRedistribution(vrm1({ name: "a", allowRedistribution: true }))).toEqual({
        allowed: true,
        spec: "1.0",
      });
    });

    it("denies when allowRedistribution is false", () => {
      expect(evaluateVrmRedistribution(vrm1({ name: "a", allowRedistribution: false }))).toEqual({
        allowed: false,
        reason: "prohibited",
      });
    });

    it("denies when allowRedistribution is missing or not a boolean", () => {
      expect(evaluateVrmRedistribution(vrm1({ name: "a" }))).toEqual({ allowed: false, reason: "undetermined" });
      expect(evaluateVrmRedistribution(vrm1({ allowRedistribution: "true" }))).toEqual({
        allowed: false,
        reason: "undetermined",
      });
    });
  });

  describe("VRM 0.x", () => {
    it("allows an open licence", () => {
      for (const licenseName of ["CC0", "CC_BY", "CC_BY_NC", "CC_BY_SA", "CC_BY_ND"]) {
        expect(evaluateVrmRedistribution(vrm0({ licenseName }))).toEqual({ allowed: true, spec: "0.x" });
      }
    });

    it("denies Redistribution_Prohibited", () => {
      expect(evaluateVrmRedistribution(vrm0({ licenseName: "Redistribution_Prohibited" }))).toEqual({
        allowed: false,
        reason: "prohibited",
      });
    });

    it("denies an unclear licence (Other, missing, unknown)", () => {
      expect(evaluateVrmRedistribution(vrm0({ licenseName: "Other", otherLicenseUrl: "https://example.test" }))).toEqual({
        allowed: false,
        reason: "undetermined",
      });
      expect(evaluateVrmRedistribution(vrm0({ title: "x" }))).toEqual({ allowed: false, reason: "undetermined" });
      expect(evaluateVrmRedistribution(vrm0({ licenseName: "Something_New" }))).toEqual({
        allowed: false,
        reason: "undetermined",
      });
      expect(evaluateVrmRedistribution(vrm0({ licenseName: " CC0 " })).allowed).toBe(false);
    });
  });

  describe("no or broken metadata (fail closed)", () => {
    it("denies a GLB without VRM metadata", () => {
      expect(evaluateVrmRedistribution(glb({ asset: { version: "2.0" } }))).toEqual({
        allowed: false,
        reason: "no-meta",
      });
      expect(evaluateVrmRedistribution(glb({ extensions: { VRM: {} } }))).toEqual({
        allowed: false,
        reason: "no-meta",
      });
    });

    it("denies bytes that are not a GLB", () => {
      expect(evaluateVrmRedistribution(new Uint8Array([1, 2, 3]))).toEqual({ allowed: false, reason: "invalid" });
      expect(evaluateVrmRedistribution(new TextEncoder().encode("not a vrm file at all"))).toEqual({
        allowed: false,
        reason: "invalid",
      });
      expect(evaluateVrmRedistribution(undefined)).toEqual({ allowed: false, reason: "invalid" });
    });

    it("denies a truncated GLB", () => {
      const bytes = vrm1({ allowRedistribution: true });
      expect(evaluateVrmRedistribution(bytes.subarray(0, bytes.length - 8))).toEqual({
        allowed: false,
        reason: "invalid",
      });
    });

    it("denies a GLB with a second JSON chunk", () => {
      const first = vrm1({ allowRedistribution: true });
      const second = vrm1({ allowRedistribution: false }).subarray(12);
      const bytes = new Uint8Array(first.length + second.length);
      bytes.set(first);
      bytes.set(second, first.length);
      new DataView(bytes.buffer).setUint32(8, bytes.length, true);
      expect(evaluateVrmRedistribution(bytes)).toEqual({ allowed: false, reason: "invalid" });
    });
  });

  it("requires every metadata block to allow when a file carries both", () => {
    const both = (v0: string, v1: boolean) =>
      glb({
        extensions: {
          VRM: { meta: { licenseName: v0 } },
          VRMC_vrm: { meta: { allowRedistribution: v1 } },
        },
      });
    expect(evaluateVrmRedistribution(both("CC0", true)).allowed).toBe(true);
    expect(evaluateVrmRedistribution(both("CC0", false)).allowed).toBe(false);
    expect(evaluateVrmRedistribution(both("Redistribution_Prohibited", true)).allowed).toBe(false);
    expect(evaluateVrmRedistribution(glb({
      extensions: { VRM: { meta: null }, VRMC_vrm: { meta: { allowRedistribution: true } } },
    })).allowed).toBe(false);
  });
});

describe("catalog VRM transfers", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("indexedDB", new IDBFactory());
    // fake-indexeddb uses Node's structured clone, which preserves Node Blob methods.
    vi.stubGlobal("Blob", NodeBlob);
    vi.mocked(ensureNode, { partial: true }).mockResolvedValue({
      isRoomJoined: () => false,
      joinRoomAsync: vi.fn().mockResolvedValue(undefined),
      leaveRoom: vi.fn(),
      sendMessage: vi.fn(),
    });
  });

  afterEach(() => {
    disconnectCatalog();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each([
    { label: "VRM 0.x with permission", bytes: vrm0({ licenseName: "CC0" }), allowed: true },
    { label: "VRM 1.0 without permission", bytes: vrm1({ allowRedistribution: false }), allowed: false },
    { label: "a model without metadata", bytes: glb({ asset: { version: "2.0" } }), allowed: false },
  ])("publishes $label according to its redistribution permission", async ({ bytes, allowed }) => {
    const model = await importVrmFile(new File([bytes], "avatar.vrm"));
    const character = createCharacter("Nora");
    character.avatar = { kind: "vrm", blobKey: model.id, checksum: model.checksum, fileName: model.name };
    saveCharacter(character);
    vi.mocked(storage_add).mockImplementation(async (name) => name === model.name ? "model-cid" : "catalog-cid");

    const state = await publishCharacter(character.id, "public");
    expect(state.vrmWithheld).toBe(allowed ? undefined : true);
    expect(getCatalogEntry(character.id)?.hasVrm).toBe(allowed);
    expect(getCatalogEntry(character.id)?.vrmCid).toBeUndefined();
    const uploads = vi.mocked(storage_add).mock.calls;
    expect(uploads).toHaveLength(allowed ? 2 : 1);
    if (allowed) expect(uploads[0]).toEqual([model.name, bytes]);
    const payload = JSON.parse(new TextDecoder().decode(uploads.at(-1)?.[1]));
    expect(payload.character.sheet.name).toBe("Nora");
    expect(payload.character.avatar?.kind ?? null).toBe(allowed ? "vrm" : null);
    expect(payload.vrmCid).toBe(allowed ? "model-cid" : undefined);
  });

  it.each([
    { bytes: vrm1({ allowRedistribution: true }), allowed: true },
    { bytes: vrm0({ licenseName: "Redistribution_Prohibited" }), allowed: false },
  ])("previews on the stage and saves only on explicit import (redistribution allowed: $allowed)", async ({ bytes, allowed }) => {
    const character = createCharacter("Nora");
    character.avatar = { kind: "vrm", blobKey: "remote", checksum: "remote-checksum", fileName: "avatar.vrm" };
    const file = await buildCharacterExportFile(character);
    const payload = {
      app: "tc-town", kind: "catalog-character", version: 1, character: file.characters[0], world: null, vrmCid: "model-cid",
    };
    vi.mocked(storage_get).mockImplementation(async (cid) =>
      cid === "model-cid" ? bytes : new TextEncoder().encode(JSON.stringify(payload)));
    upsertCatalogEntry({
      entryId: character.id, name: character.sheet.name, summary: "", hasVrm: true,
      cid: "catalog-cid", fromId: "remote-author", fromName: "", publishedAt: 1, updatedAt: 1, receivedAt: 1,
    });

    const [actor] = await preparePlazaActors(1);
    expect(actor.name).toBe("Nora");
    expect(Boolean(actor.avatar)).toBe(allowed);
    expect(await listVrmModels()).toEqual([]);
    const vault = createVaultAdapter();
    expect((await vault.snapshot()).records.vrmModels).toEqual([]);

    const result = await fetchAndImportCatalogCid("catalog-cid");
    expect(result.vrmBlocked).toBe(!allowed);
    expect(Boolean(getCharacter(character.id)?.avatar)).toBe(allowed);
    expect(await listVrmModels()).toHaveLength(allowed ? 1 : 0);
    expect((await vault.snapshot()).records.vrmModels).toHaveLength(allowed ? 1 : 0);
  });

  it("applies the same permission check to embedded legacy VRMs", async () => {
    const character = createCharacter("Nora");
    const bytes = vrm1({ allowRedistribution: false });
    vi.mocked(storage_get).mockResolvedValue(new TextEncoder().encode(JSON.stringify({
      app: "tc-town", kind: "catalog-character", version: 1, world: null,
      character: {
        ...character,
        avatar: { kind: "vrm", fileName: "avatar.vrm", dataUrl: `data:model/gltf-binary;base64,${btoa(String.fromCharCode(...bytes))}` },
      },
    })));

    expect(await fetchAndImportCatalogCid("legacy-cid")).toMatchObject({ vrmBlocked: true });
    expect(getCharacter(character.id)?.avatar).toBeNull();
    expect(await listVrmModels()).toHaveLength(0);
  });

  it("does not relay an unchecked model CID from older catalog history", async () => {
    const entry: CatalogEntryWire = {
      type: "tc-town:catalog-entry", entryId: "old-entry", name: "Nora", summary: "", hasVrm: true,
      cid: "old-catalog", vrmCid: "unchecked-model", fromId: "remote-author", fromName: "",
      publishedAt: 1, updatedAt: 1, signature: "signature",
    };
    const allowedEntry = { ...entry, entryId: "allowed-entry", vrmCid: "checked-model" };
    appendCatalogWireLog(entry);
    appendCatalogWireLog(allowedEntry);
    vi.mocked(storage_get).mockResolvedValueOnce(vrm1({ allowRedistribution: true }));
    await importCatalogVrmModel("checked-model", "avatar.vrm");
    vi.useFakeTimers();
    await connectCatalog();

    const listener = vi.mocked(subscribeRoom).mock.calls[0][1];
    const request = new TextEncoder().encode(JSON.stringify({ type: "tc-town:catalog-history-request" }));
    listener(EVENT_RAW, "requester", request);
    await vi.advanceTimersByTimeAsync(400);

    const node = await ensureNode();
    expect(node.sendMessage).toHaveBeenCalledExactlyOnceWith("requester", allowedEntry, DELIVERY_RELIABLE, CATALOG_ROOM_ID);
  });
});

describe("readGlbJson / evaluateGltfRedistribution", () => {
  it("round-trips the JSON chunk", () => {
    expect(readGlbJson(glb({ a: 1 }))).toEqual({ a: 1 });
  });

  it("judges already-parsed glTF JSON", () => {
    expect(evaluateGltfRedistribution({ extensions: { VRMC_vrm: { meta: { allowRedistribution: true } } } })).toEqual({
      allowed: true,
      spec: "1.0",
    });
  });
});

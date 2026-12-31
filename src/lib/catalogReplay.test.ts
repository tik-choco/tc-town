// @vitest-environment happy-dom
import { createDidIdentity, signStringWithDidIdentity, stableStringify, type DidIdentity } from "@tik-choco/mistai/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectCatalog, disconnectCatalog, publishCharacter, unpublishCharacter } from "./catalog";
import { appendCatalogWireLog, getCatalogEntry, getLastAnnouncement, isOutdatedCatalogWire, loadCatalogWireLog, removeCatalogEntry } from "./catalogStore";
import type { CatalogEntryWire, CatalogRemoveWire, SignedCatalogWire } from "./catalogTypes";
import { createCharacter } from "./characterStorage";
import { ensureNode, subscribeRoom } from "@tik-choco/mistseed/node";
import { EVENT_RAW, storage_add } from "./mistClient";
import { signWireFields, verifyWire } from "./wireSign";

vi.mock("@tik-choco/mistseed/node", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistseed/node")>(),
  ensureNode: vi.fn(),
  subscribeRoom: vi.fn(() => () => {}),
}));
vi.mock("./mistClient", async (importOriginal) => ({
  ...await importOriginal<typeof import("./mistClient")>(),
  storage_add: vi.fn(),
  localNodeId: () => "self",
}));
vi.mock("./wireSign", async (importOriginal) => {
  const original = await importOriginal<typeof import("./wireSign")>();
  return { signWireFields: vi.fn(original.signWireFields), verifyWire: vi.fn(original.verifyWire) };
});

const sendMessage = vi.fn();
let author: DidIdentity;
let stranger: DidIdentity;

beforeEach(async () => {
  localStorage.clear();
  sendMessage.mockReset();
  vi.mocked(subscribeRoom).mockClear();
  vi.mocked(storage_add).mockReset().mockResolvedValue("dummy-cid");
  vi.mocked(ensureNode, { partial: true }).mockResolvedValue({
    isRoomJoined: () => false, joinRoomAsync: vi.fn().mockResolvedValue(undefined), leaveRoom: vi.fn(), sendMessage,
  });
  [author, stranger] = await Promise.all([createDidIdentity(), createDidIdentity()]);
});

afterEach(() => {
  disconnectCatalog();
  vi.restoreAllMocks();
});

async function sign<T extends Record<string, unknown>>(identity: DidIdentity, fields: T) {
  return { ...fields, signature: await signStringWithDidIdentity(identity, stableStringify(fields)) };
}

function entry(updatedAt: number, by = author, entryId = "nora"): Promise<CatalogEntryWire> {
  return sign(by, {
    type: "tc-town:catalog-entry" as const, entryId, name: `v${updatedAt}`, summary: "", hasVrm: false,
    cid: `cid-${updatedAt}`, fromId: by.did, fromName: "", publishedAt: 1, updatedAt,
  });
}

function removal(timestamp: number, by = author, entryId = "nora"): Promise<CatalogRemoveWire> {
  return sign(by, { type: "tc-town:catalog-remove" as const, entryId, fromId: by.did, timestamp });
}

/** Delivers wires one by one, as if a peer sent them, and waits until each is handled. */
async function receive(...wires: Promise<Record<string, unknown>>[]) {
  await connectCatalog();
  const listener = vi.mocked(subscribeRoom).mock.lastCall![1];
  for (const wire of await Promise.all(wires)) {
    vi.mocked(verifyWire).mockClear();
    listener(EVENT_RAW, "peer", new TextEncoder().encode(JSON.stringify(wire)));
    expect(verifyWire).toHaveBeenCalledTimes(1);
    await vi.mocked(verifyWire).mock.results[0].value;
    await new Promise((resolve) => setTimeout(resolve));
  }
}

const loggedTypes = () => loadCatalogWireLog().map((wire) => [wire.type, wire.fromId]);

it("keeps a withdrawn entry off the list when a peer replays it", async () => {
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toMatchObject({ updatedAt: 10 });
  await receive(removal(20), entry(10), entry(20));
  expect(getCatalogEntry("nora")).toBeNull();
  expect(loggedTypes()).toEqual([["tc-town:catalog-remove", author.did]]);
});

it("remembers a removal of an entry it never listed, and still does after reconnecting", async () => {
  await receive(removal(20));
  disconnectCatalog();
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("lists an entry published again after the removal, and ignores replays of anything older", async () => {
  await receive(removal(20), entry(30));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-30" });
  await receive(removal(20), entry(10));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-30" });
  await receive(entry(40));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-40" });
  await receive(removal(50));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("ignores a removal by another author, before and after the entry arrives", async () => {
  await receive(removal(99, stranger), entry(10));
  expect(getCatalogEntry("nora")).toMatchObject({ fromId: author.did });
  await receive(removal(100, stranger));
  expect(getCatalogEntry("nora")).toMatchObject({ fromId: author.did });
  // The entry must also stay in the history passed on to other peers.
  expect(loggedTypes()).toContainEqual(["tc-town:catalog-entry", author.did]);

  // Nor can another author's wires undo the real author's removal.
  await receive(removal(20), removal(101, stranger), entry(102, stranger));
  removeCatalogEntry("nora");
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("ignores removals with a forged signature or an invalid time", async () => {
  await receive(entry(10));
  await receive(removal(20).then((wire) => ({ ...wire, timestamp: 30 })));
  expect(getCatalogEntry("nora")).toBeTruthy();
  const listener = vi.mocked(subscribeRoom).mock.lastCall![1];
  vi.mocked(verifyWire).mockClear();
  listener(EVENT_RAW, "peer", new TextEncoder().encode(JSON.stringify({ ...await removal(20), timestamp: "x" })));
  expect(verifyWire).not.toHaveBeenCalled();
  expect(loggedTypes()).toEqual([["tc-town:catalog-entry", author.did]]);
});

it("passes the removal on to a peer asking for the history, not the old entry", async () => {
  await receive(entry(10), removal(20), entry(10));
  const listener = vi.mocked(subscribeRoom).mock.lastCall![1];
  listener(EVENT_RAW, "newcomer", new TextEncoder().encode(JSON.stringify({ type: "tc-town:catalog-history-request" })));
  await vi.waitFor(() => expect(sendMessage.mock.calls.filter(([to]) => to === "newcomer")
    .map(([, wire]) => [wire.type, wire.timestamp])).toEqual([["tc-town:catalog-remove", 20]]));
});

it("doesn't let removals push entries out of the history, or the reverse", () => {
  const wire = (type: SignedCatalogWire["type"], entryId: string) =>
    ({ type, entryId, fromId: "did:key:dummy", timestamp: 1, updatedAt: 1 }) as unknown as SignedCatalogWire;
  const count = (type: string) => loadCatalogWireLog().filter((logged) => logged.type === type).length;
  appendCatalogWireLog(wire("tc-town:catalog-entry", "kept"));
  for (let i = 0; i <= 600; i++) appendCatalogWireLog(wire("tc-town:catalog-remove", `r${i}`));
  expect([count("tc-town:catalog-entry"), count("tc-town:catalog-remove")]).toEqual([1, 600]);
  for (let i = 0; i <= 600; i++) appendCatalogWireLog(wire("tc-town:catalog-entry", `e${i}`));
  expect([count("tc-town:catalog-entry"), count("tc-town:catalog-remove")]).toEqual([600, 600]);
  expect(loadCatalogWireLog().some(({ entryId }) => entryId === "kept" || entryId === "r0")).toBe(false);
});

const dummyRemoval = (entryId: string, fromId = "did:key:dummy", timestamp = 1): CatalogRemoveWire =>
  ({ type: "tc-town:catalog-remove", entryId, fromId, timestamp, signature: "" });

it("still rejects the old entry after 600 later removals, and lists one published again", async () => {
  await receive(entry(10), removal(20), removal(99, stranger));
  for (let i = 0; i < 601; i++) appendCatalogWireLog(dummyRemoval(`r${i}`));
  expect(loadCatalogWireLog().some(({ entryId }) => entryId === "nora")).toBe(false);
  disconnectCatalog();

  await receive(entry(10), entry(20));
  expect(getCatalogEntry("nora")).toBeNull();
  await receive(entry(30));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-30", fromId: author.did });
  await receive(removal(20), entry(10));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-30" });
});

it("remembers the removal even after the entry published again was forgotten", async () => {
  await receive(removal(20), entry(30));
  removeCatalogEntry("nora");
  localStorage.removeItem("tc-town:catalog-wirelog-v1");
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("keeps removals logged by a version that had no separate record", async () => {
  const old = [await removal(20), ...Array.from({ length: 599 }, (_, i) => dummyRemoval(`r${i}`))];
  localStorage.setItem("tc-town:catalog-wirelog-v1", JSON.stringify(old));
  appendCatalogWireLog(dummyRemoval("last"));
  expect(loadCatalogWireLog().some(({ entryId }) => entryId === "nora")).toBe(false);
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("limits the removal times without letting one author erase another's", () => {
  const flood = Array.from({ length: 10_000 }, (_, i) => [`r${i}`, 1]);
  localStorage.setItem("tc-town:catalog-removals-v1", JSON.stringify([["did:key:nora", [["nora", 20]]], ["did:key:dummy", flood]]));
  appendCatalogWireLog(dummyRemoval("last"));
  expect(getLastAnnouncement("nora", "did:key:nora")).toEqual({ time: 20, removed: true });
  expect(getLastAnnouncement("last", "did:key:dummy")).toEqual({ time: 1, removed: true });
  expect(getLastAnnouncement("r1", "did:key:dummy")).toBeNull();
  expect(getLastAnnouncement("r2", "did:key:dummy")).toEqual({ time: 1, removed: true });
});

const REMOVALS_KEY = "tc-town:catalog-removals-v1";
const fill = (count: number, time: number) => Array.from({ length: count }, (_, i) => [`r${i}`, time]);

it("still rejects old entries of an author whose removals were too many to keep", async () => {
  localStorage.setItem(REMOVALS_KEY, JSON.stringify([[author.did, [...fill(9_999, 25), ["nora", 20]]]]));
  await receive(entry(5, author, "live"), entry(5, stranger, "other"));
  await receive(removal(30, author, "last"));
  localStorage.removeItem("tc-town:catalog-wirelog-v1");
  expect(getLastAnnouncement("nora", author.did)).toBeNull(); // no longer kept individually

  await receive(entry(10), entry(20));
  expect(getCatalogEntry("nora")).toBeNull();
  // Entries already listed, and other authors' entries, are unaffected.
  await receive(entry(5, author, "live"), entry(6, stranger, "other"), entry(5, stranger, "new"));
  expect(getCatalogEntry("live")).toBeTruthy();
  expect(getCatalogEntry("other")).toMatchObject({ updatedAt: 6 });
  expect(getCatalogEntry("new")).toBeTruthy();
  // Published again, updated and withdrawn as usual.
  await receive(entry(21));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-21" });
  await receive(removal(22), entry(21));
  expect(getCatalogEntry("nora")).toBeNull();
  // A listed entry can be withdrawn by a removal older than the boundary.
  await receive(removal(6, author, "live"), entry(5, author, "live"));
  expect(getCatalogEntry("live")).toBeNull();
});

it("still rejects old entries when the removals come from too many authors", async () => {
  const others = Array.from({ length: 10_050 }, (_, i) => [`did:key:dummy${i}`, [["x", 20]]]);
  localStorage.setItem(REMOVALS_KEY, JSON.stringify([[author.did, [["nora", 20]]], ...others]));
  appendCatalogWireLog(dummyRemoval("last", "did:key:last", 20));
  const stored: [string, unknown[], number?][] = JSON.parse(localStorage.getItem(REMOVALS_KEY)!);
  expect(stored.reduce((sum, [, times]) => sum + times.length, 0)).toBe(10_000);
  expect(stored[0]).toEqual([author.did, [], 20]);
  const replay = (fromId: string, updatedAt: number) =>
    isOutdatedCatalogWire({ type: "tc-town:catalog-entry", entryId: "x", fromId, updatedAt } as CatalogEntryWire);
  for (const i of [0, 40, 60, 10_049]) {
    expect([replay(`did:key:dummy${i}`, 20), replay(`did:key:dummy${i}`, 21)]).toEqual([true, false]);
  }
  await receive(entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
  await receive(entry(21));
  expect(getCatalogEntry("nora")).toMatchObject({ cid: "cid-21" });
});

it("never sets the boundary in the future", () => {
  const future = Date.now() + 1e9;
  localStorage.setItem(REMOVALS_KEY, JSON.stringify([["did:key:dummy", [...fill(10_000, future), ["past", 20]]]]));
  appendCatalogWireLog(dummyRemoval("last", "did:key:dummy", future));
  const [[, times, floor]] = JSON.parse(localStorage.getItem(REMOVALS_KEY)!);
  expect([times.length, floor]).toEqual([10_001, 20]);
});

it("publishes with a time after all own removals when the clock was set back", async () => {
  const withdrawn = createCharacter("Nora").id;
  const { id } = createCharacter("Mio");
  const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
  await publishCharacter(withdrawn, "public");
  await unpublishCharacter(withdrawn);
  now.mockReturnValue(1_000);
  await publishCharacter(id, "public");
  expect(sendMessage.mock.lastCall![1]).toMatchObject({ entryId: id, publishedAt: 1_000, updatedAt: 5_001 });
});

it("treats an unreadable removal record as empty", async () => {
  for (const broken of ["{", "{}", '[null,["did:key:dummy",[null,["x","y"]]]]']) {
    localStorage.setItem("tc-town:catalog-removals-v1", broken);
    expect(getLastAnnouncement("x", "did:key:dummy")).toBeNull();
  }
  await receive(removal(20), entry(10));
  expect(getCatalogEntry("nora")).toBeNull();
});

it("sends times peers accept even when this device's clock was set back", async () => {
  const { id } = createCharacter("Nora");
  const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
  await publishCharacter(id, "public");
  now.mockReturnValue(1_000);
  await unpublishCharacter(id);
  expect(getCatalogEntry(id)).toBeNull();
  await publishCharacter(id, "public");
  const [first, removed, again] = sendMessage.mock.calls.map(([, wire]) => wire);
  expect(removed.timestamp).toBeGreaterThanOrEqual(first.updatedAt);
  expect(again.updatedAt).toBeGreaterThan(removed.timestamp);
  expect(getCatalogEntry(id)).toMatchObject({ updatedAt: again.updatedAt });
});

it("signs the removal again when an update is announced while it is being signed", async () => {
  const { id } = createCharacter("Nora");
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  await publishCharacter(id, "public");
  const original = vi.mocked(signWireFields).getMockImplementation()!;
  vi.mocked(signWireFields).mockImplementationOnce(async (fields) => {
    now.mockReturnValue(2_000);
    await publishCharacter(id, "public");
    return original(fields);
  });
  await unpublishCharacter(id);
  const sent = sendMessage.mock.calls.map(([, wire]) => [wire.type, wire.updatedAt ?? wire.timestamp]);
  expect(sent).toEqual([
    ["tc-town:catalog-entry", 1_000], ["tc-town:catalog-entry", 2_000], ["tc-town:catalog-remove", 2_000],
  ]);
  expect(getCatalogEntry(id)).toBeNull();
});

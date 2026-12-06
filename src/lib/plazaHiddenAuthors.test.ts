// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hideAuthor,
  isAuthorHidden,
  listHiddenAuthors,
  subscribeHiddenAuthors,
  unhideAuthor,
  withoutHiddenAuthors,
} from "./plazaHiddenAuthors";

const KEY = "tc-town:plaza-hidden-authors-v1";

beforeEach(() => {
  localStorage.clear();
});

describe("hidden authors list", () => {
  it("adds and removes an author", () => {
    expect(isAuthorHidden("did:a")).toBe(false);
    hideAuthor("did:a", "Alice");
    expect(isAuthorHidden("did:a")).toBe(true);
    expect(listHiddenAuthors().map((a) => [a.fromId, a.fromName])).toEqual([["did:a", "Alice"]]);

    unhideAuthor("did:a");
    expect(isAuthorHidden("did:a")).toBe(false);
    expect(listHiddenAuthors()).toEqual([]);
  });

  it("does not duplicate an author hidden twice and ignores empty ids", () => {
    hideAuthor("did:a", "Alice");
    hideAuthor("did:a", "Alice again");
    hideAuthor("", "nobody");
    expect(listHiddenAuthors()).toHaveLength(1);
    expect(listHiddenAuthors()[0].fromName).toBe("Alice");
  });

  it("keeps the list after a reload (a fresh module instance reads the same storage)", async () => {
    hideAuthor("did:a", "Alice");
    hideAuthor("did:b", "");
    unhideAuthor("did:b");

    vi.resetModules();
    const reloaded = await import("./plazaHiddenAuthors");
    expect(reloaded.isAuthorHidden("did:a")).toBe(true);
    expect(reloaded.isAuthorHidden("did:b")).toBe(false);
    expect(reloaded.listHiddenAuthors().map((a) => a.fromId)).toEqual(["did:a"]);

    reloaded.unhideAuthor("did:a");
    vi.resetModules();
    const again = await import("./plazaHiddenAuthors");
    expect(again.listHiddenAuthors()).toEqual([]);
  });

  it("stores the list only in this device's localStorage", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      hideAuthor("did:a", "Alice");
      unhideAuthor("did:a");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    hideAuthor("did:a", "Alice");
    expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(1);
  });

  it("notifies subscribers on change and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeHiddenAuthors(listener);
    hideAuthor("did:a");
    unhideAuthor("did:a");
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    hideAuthor("did:a");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("survives corrupted storage", () => {
    localStorage.setItem(KEY, "{not json");
    expect(listHiddenAuthors()).toEqual([]);
    localStorage.setItem(KEY, JSON.stringify([{ fromId: "" }, 3, null, { fromId: "did:ok" }, { fromId: "did:ok" }]));
    expect(listHiddenAuthors().map((a) => a.fromId)).toEqual(["did:ok"]);
  });

  it("filters hidden authors' entries out of a list", () => {
    hideAuthor("did:b");
    const entries = [{ fromId: "did:a" }, { fromId: "did:b" }, { fromId: "did:c" }];
    expect(withoutHiddenAuthors(entries).map((e) => e.fromId)).toEqual(["did:a", "did:c"]);
    unhideAuthor("did:b");
    expect(withoutHiddenAuthors(entries)).toHaveLength(3);
  });
});

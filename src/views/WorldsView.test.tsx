// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import firstRunMessages from "../i18n/firstRun.json";
import storageMessages from "../i18n/worldsStorage.json";
import { LANGUAGES, loadAppSettings, type Language } from "../lib/appSettings";
import { createWorld, listWorlds } from "../lib/worlds";
import { WorldsView } from "./WorldsView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../components/CharacterAvatar", () => ({ CharacterAvatar: () => null }));

class MemoryStorage {
  private data = new Map<string, string>();
  failWrites = false;
  failReads = false;
  get length() { return this.data.size; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  getItem(key: string) {
    if (this.failReads && key === "tc-town:worlds") throw new DOMException("Access denied", "SecurityError");
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
    this.data.set(key, String(value));
  }
  removeItem(key: string) { this.data.delete(key); }
  clear() { this.data.clear(); }
}

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderView(language: Language) {
  vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
  render(<AppSettingsProvider><WorldsView /></AppSettingsProvider>);
}

describe.each(LANGUAGES)("WorldsView (%s)", (language) => {
  const firstRun = firstRunMessages[language];
  const storageText = storageMessages[language];

  it("shows an empty state with a create action when there are no worlds", () => {
    renderView(language);
    expect(screen.getByText(firstRun.worlds)).toBeTruthy();
    const create = screen.getByRole("button", { name: firstRun.createWorld });
    fireEvent.click(create);
    expect(document.activeElement).toBe(screen.getByPlaceholderText("新しい世界観の名前"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains a failed save instead of losing the new world", () => {
    renderView(language);
    storage.failWrites = true;
    const input = screen.getByPlaceholderText("新しい世界観の名前") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Harbor" } });
    fireEvent.click(screen.getByText("作成"));

    expect(screen.getByRole("alert").textContent).toBe(storageText.saveError);
    expect(input.value).toBe("Harbor");
    expect(listWorlds()).toEqual([]);

    // Once storage works again, retrying succeeds and clears the error.
    storage.failWrites = false;
    fireEvent.click(screen.getByText("作成"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listWorlds().map((world) => world.name)).toEqual(["Harbor"]);
  });

  it("explains a failed load of stored worlds", () => {
    createWorld("Existing");
    storage.failReads = true;
    renderView(language);
    expect(screen.getByRole("alert").textContent).toBe(storageText.loadError);
  });
});

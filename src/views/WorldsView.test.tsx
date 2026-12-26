// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import firstRunMessages from "../i18n/firstRun.json";
import worldsMessages from "../i18n/worlds.json";
import storageMessages from "../i18n/worldsStorage.json";
import { LANGUAGES, loadAppSettings, type Language } from "../lib/appSettings";
import { requestChatCompletion } from "../lib/llm";
import { createWorld, getWorld, listWorlds, saveWorld } from "../lib/worlds";
import { WorldsView } from "./WorldsView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/llm", () => ({ requestChatCompletion: vi.fn() }));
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderView(language: Language) {
  vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
  render(<AppSettingsProvider><WorldsView /></AppSettingsProvider>);
}

describe.each(LANGUAGES)("WorldsView (%s)", (language) => {
  const firstRun = firstRunMessages[language];
  const text = worldsMessages[language];
  const storageText = storageMessages[language];

  it("shows an empty state with a create action when there are no worlds", () => {
    renderView(language);
    expect(screen.getByText(firstRun.worlds)).toBeTruthy();
    const create = screen.getByRole("button", { name: firstRun.createWorld });
    fireEvent.click(create);
    expect(document.activeElement).toBe(screen.getByPlaceholderText(text.newNamePlaceholder));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains a failed save instead of losing the new world", () => {
    renderView(language);
    storage.failWrites = true;
    const input = screen.getByPlaceholderText(text.newNamePlaceholder) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Harbor" } });
    fireEvent.click(screen.getByRole("button", { name: firstRun.create }));

    expect(screen.getByRole("alert").textContent).toBe(storageText.saveError);
    expect(input.value).toBe("Harbor");
    expect(listWorlds()).toEqual([]);

    // Once storage works again, retrying succeeds and clears the error.
    storage.failWrites = false;
    fireEvent.click(screen.getByRole("button", { name: firstRun.create }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listWorlds().map((world) => world.name)).toEqual(["Harbor"]);
  });

  it("explains a failed load of stored worlds", () => {
    createWorld("Existing");
    storage.failReads = true;
    renderView(language);
    expect(screen.getByRole("alert").textContent).toBe(storageText.loadError);
  });

  it("labels the editor, template and delete confirmation in the selected language", () => {
    const world = createWorld("$& Harbor");
    renderView(language);
    const shown = [
      text.noDescription, text.autosave, text.name, text.description,
      text.enrich, text.members, text.noMembers,
    ];
    for (const label of shown) expect(screen.getByText(label)).toBeTruthy();
    // Outside Japanese, no kana may be left anywhere on the screen.
    if (language !== "ja") expect(document.body.innerHTML).not.toMatch(/[\u3040-\u30ff]/);

    fireEvent.click(screen.getByRole("button", { name: text.insertTemplate }));
    const description = screen.getByPlaceholderText(text.descriptionPlaceholder) as HTMLTextAreaElement;
    expect(description.value).toBe(text.descriptionTemplate);

    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    fireEvent.click(screen.getByRole("button", { name: text.delete }));
    expect(confirm).toHaveBeenCalledWith(text.deleteConfirm.replace("{name}", () => "$& Harbor"));
    expect(getWorld(world.id)).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: text.delete }));
    expect(getWorld(world.id)).toBeUndefined();
  });

  it("explains a failed AI expansion", async () => {
    createWorld("Harbor");
    vi.mocked(requestChatCompletion).mockRejectedValueOnce(new Error("dummy failure"));
    renderView(language);
    fireEvent.click(screen.getByRole("button", { name: text.enrich }));
    expect(await screen.findByText(text.enrichError.replace("{error}", "dummy failure"))).toBeTruthy();
  });
});

describe("WorldsView description generation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  function startGeneration() {
    let resolveResponse!: (description: string) => void;
    vi.mocked(requestChatCompletion).mockReturnValueOnce(new Promise((resolve) => {
      resolveResponse = resolve;
    }));
    fireEvent.click(screen.getByRole("button", { name: worldsMessages.en.enrich }));

    return async () => {
      await act(async () => resolveResponse("Generated description"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
    };
  }

  it("preserves both stored descriptions after switching worlds", async () => {
    const harbor = createWorld("Harbor");
    const forest = createWorld("Forest");
    saveWorld({ ...harbor, description: "Harbor description" });
    saveWorld({ ...forest, description: "Forest description" });
    renderView("en");

    const finishGeneration = startGeneration();
    fireEvent.click(screen.getByRole("button", { name: /Forest/ }));
    await finishGeneration();

    expect(getWorld(harbor.id)?.description).toBe("Harbor description");
    expect(getWorld(forest.id)?.description).toBe("Forest description");
  });

  it("preserves a description edited while generation is pending", async () => {
    const world = createWorld("Harbor");
    renderView("en");

    const finishGeneration = startGeneration();
    const description = screen.getByPlaceholderText(worldsMessages.en.descriptionPlaceholder);
    fireEvent.input(description, { target: { value: "Handwritten description" } });
    await finishGeneration();

    expect(getWorld(world.id)?.description).toBe("Handwritten description");
  });

  it("saves the generated description when the draft stays current", async () => {
    const world = createWorld("Harbor");
    renderView("en");

    const description = screen.getByPlaceholderText(worldsMessages.en.descriptionPlaceholder);
    fireEvent.input(description, { target: { value: "Original description" } });
    const finishGeneration = startGeneration();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(getWorld(world.id)?.description).toBe("Original description");
    await finishGeneration();

    expect(getWorld(world.id)?.description).toBe("Generated description");
  });
});

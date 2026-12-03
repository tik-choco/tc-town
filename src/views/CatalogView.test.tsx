// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import catalogMessages from "../i18n/catalog.json";
import { LANGUAGES, loadAppSettings, type Language } from "../lib/appSettings";
import { connectCatalog } from "../lib/catalog";
import { CatalogView } from "./CatalogView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/catalog", () => ({
  connectCatalog: vi.fn(),
  disconnectCatalog: vi.fn(),
  listCatalogEntries: () => [],
  subscribeCatalogDirectory: () => () => {},
  getCatalogProfile: () => ({ displayName: "" }),
  subscribeCatalogProfile: () => () => {},
}));
vi.mock("../lib/characterStorage", () => ({
  listCharacters: () => [],
  subscribeCharacters: () => () => {},
}));
vi.mock("../crypto/didIdentity", () => ({
  ensureDidIdentity: async () => ({ did: "local" }),
}));
vi.mock("./ChatView", () => ({ setPendingChatCharacterId: vi.fn() }));
vi.mock("./PlazaStage", () => ({ PlazaStage: () => null }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function renderView(language: Language) {
  vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
  render(<AppSettingsProvider><CatalogView /></AppSettingsProvider>);
}

describe.each(LANGUAGES)("CatalogView (%s)", (language) => {
  const messages = catalogMessages[language];

  it("explains an empty catalog after connecting", async () => {
    vi.mocked(connectCatalog).mockResolvedValue(undefined);
    renderView(language);

    expect(await screen.findByText(messages.empty)).toBeTruthy();
    expect(screen.getByRole("button", { name: messages.createCharacter })).toBeTruthy();
  });

  it("explains a failed join and lets the user reconnect", async () => {
    vi.mocked(connectCatalog)
      .mockRejectedValueOnce(new Error("Transport unavailable"))
      .mockResolvedValueOnce(undefined);
    renderView(language);

    expect((await screen.findByRole("alert")).textContent).toBe(messages.joinError);
    expect(screen.queryByText(messages.empty)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: messages.reconnect }));
    expect(await screen.findByText(messages.empty)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

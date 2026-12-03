// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../app";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import messages from "../i18n/catalog.json";
import { saveAppSettings } from "../lib/appSettings";
import { connectCatalog, fetchAndImportCatalogCid, listCatalogEntries } from "../lib/catalog";
import { listCharacters } from "../lib/characterStorage";

vi.mock("../lib/catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/catalog")>(),
  connectCatalog: vi.fn(),
  disconnectCatalog: vi.fn(),
  listCatalogEntries: vi.fn(() => []),
  fetchAndImportCatalogCid: vi.fn(),
}));
vi.mock("../crypto/didIdentity", () => ({ ensureDidIdentity: async () => ({ did: "local" }) }));
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("@tik-choco/mistai/preact", async (importOriginal) => ({
  ...await importOriginal(),
  useRoomProviders: () => {},
  useLlmConfig: () => ({ config: { providers: [] } }),
}));
vi.mock("./PlazaStage", () => ({ PlazaStage: () => null }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.resetAllMocks();
});

it.each([
  ["ja", "loading"],
  ["en", "populated"],
  ["zh-CN", "failed"],
] as const)("opens first character creation in %s with catalog %s", async (language, state) => {
  saveAppSettings({ language, theme: "light" });
  if (state === "loading") {
    vi.mocked(connectCatalog).mockReturnValue(new Promise(() => {}));
  } else if (state === "failed") {
    vi.mocked(connectCatalog).mockRejectedValue(new Error("offline"));
  } else {
    vi.mocked(connectCatalog).mockResolvedValue(undefined);
    vi.mocked(listCatalogEntries).mockReturnValue([{
      entryId: "sample", name: "Public character", summary: "", hasVrm: false,
      cid: "example", fromId: "visitor", fromName: "Visitor", publishedAt: 1, updatedAt: 1, receivedAt: 1,
    }]);
  }

  const { container } = render(<AppSettingsProvider><App /></AppSettingsProvider>);
  fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  if (state === "populated") expect(await screen.findByText("Public character")).toBeTruthy();
  if (state === "failed") expect(await screen.findByText(messages[language].joinError)).toBeTruthy();

  const header = within(container.querySelector(".cat-page-head")!);
  const shortcut = header.getByRole<HTMLButtonElement>("button", { name: messages[language].createCharacter });
  expect(header.getByText(messages[language].firstCharacter)).toBeTruthy();
  expect(shortcut.disabled).toBe(false);
  expect(shortcut.tabIndex).toBe(0);
  fireEvent.click(shortcut);

  const name = screen.getByPlaceholderText("新しいキャラクター名");
  await waitFor(() => expect(document.activeElement).toBe(name));
  fireEvent.input(name, { target: { value: "Local character" } });
  fireEvent.keyDown(name, { key: "Enter" });
  expect(listCharacters()[0]?.sheet.name).toBe("Local character");
});

it("opens and imports a catalog share link on startup", async () => {
  history.replaceState(null, "", "/#catalog=local-share");
  vi.mocked(connectCatalog).mockReturnValue(new Promise(() => {}));
  vi.mocked(fetchAndImportCatalogCid).mockRejectedValue(new Error("offline"));
  render(<AppSettingsProvider><App /></AppSettingsProvider>);

  await waitFor(() => expect(fetchAndImportCatalogCid).toHaveBeenCalledExactlyOnceWith("local-share"));
  expect(location.hash).toBe("");
  expect(await screen.findByText(messages.ja.importError)).toBeTruthy();
});

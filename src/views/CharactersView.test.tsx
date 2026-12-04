// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import importMessages from "../i18n/characterImport.json";
import characterMessages from "../i18n/characters.json";
import { createCharacter } from "../lib/characterStorage";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { CharactersView } from "./CharactersView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../lib/catalog", () => ({ getPublishState: () => null, subscribePublished: () => () => {} }));
vi.mock("@tik-choco/mistai/preact", () => ({
  useLlmConfig: () => ({ config: {} }),
  REASONING_EFFORT_OPTIONS: ["none"],
  buildTtsVoiceOptionValues: () => [],
  TwoPaneModelPicker: () => null,
  ChoicePicker: () => null,
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe.each(LANGUAGES)("CharactersView (%s)", (language) => {
  it("offers create and import actions and explains invalid JSON imports", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const { container } = render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
    const firstRun = firstRunMessages[language];
    const messages = importMessages[language];

    expect(screen.getByText(firstRun.characters)).toBeTruthy();
    expect(screen.queryByText(characterMessages[language].backupNotice)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: firstRun.createCharacter }));
    expect(document.activeElement).toBe(screen.getByRole("textbox"));

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const pickFile = vi.spyOn(input, "click");
    fireEvent.click(screen.getByRole("button", { name: messages.importJson }));
    expect(pickFile).toHaveBeenCalledOnce();

    const file = new File(["{"], "invalid.json", { type: "application/json" });
    vi.spyOn(input, "files", "get").mockReturnValue([file] as unknown as FileList);
    fireEvent.change(input);
    expect((await screen.findByRole("alert")).textContent).toBe(messages.invalidJson);
    expect(screen.getByRole("button", { name: messages.importJson })).toBeTruthy();
  });

  it.each(["exportBackup", "dismissBackup"] as const)("remembers %s for a saved character", async (action) => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    createCharacter("A saved character");
    const messages = characterMessages[language];
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const view = <AppSettingsProvider><CharactersView /></AppSettingsProvider>;
    const { unmount } = render(view);

    expect(await screen.findByText(messages.backupNotice)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: messages[action] }));
    await waitFor(() => expect(screen.queryByText(messages.backupNotice)).toBeNull());
    expect(download).toHaveBeenCalledTimes(action === "exportBackup" ? 1 : 0);

    unmount();
    render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
    expect(await screen.findByRole("heading", { name: "A saved character" })).toBeTruthy();
    expect(screen.queryByText(messages.backupNotice)).toBeNull();
  });
});

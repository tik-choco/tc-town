// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import importMessages from "../i18n/characterImport.json";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { CharactersView } from "./CharactersView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../lib/catalog", () => ({ subscribePublished: () => () => {} }));
vi.mock("@tik-choco/mistai/preact", () => ({ useLlmConfig: () => ({ config: {} }) }));

afterEach(cleanup);

describe.each(LANGUAGES)("CharactersView (%s)", (language) => {
  it("offers create and import actions and explains invalid JSON imports", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const { container } = render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
    const firstRun = firstRunMessages[language];
    const messages = importMessages[language];

    expect(screen.getByText(firstRun.characters)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: firstRun.createCharacter }));
    expect(document.activeElement).toBe(screen.getByRole("textbox"));

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const pickFile = vi.spyOn(input, "click");
    fireEvent.click(screen.getByRole("button", { name: messages.importJson }));
    expect(pickFile).toHaveBeenCalledOnce();

    const file = new File(["{"], "invalid.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });
    expect((await screen.findByRole("alert")).textContent).toBe(messages.invalidJson);
    expect(screen.getByRole("button", { name: messages.importJson })).toBeTruthy();
  });
});

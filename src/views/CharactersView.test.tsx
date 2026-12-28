// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import importMessages from "../i18n/characterImport.json";
import characterMessages from "../i18n/characters.json";
import axisMessages from "../i18n/characterEvaluationAxes.json";
import worldMessages from "../i18n/worlds.json";
import { getPublishState, publishCharacter, unpublishCharacter } from "../lib/catalog";
import { CHARACTER_AXES } from "../lib/characterEvaluation";
import { createCharacter, getCharacter, listCharacters, saveCharacter } from "../lib/characterStorage";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { CharactersView } from "./CharactersView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../lib/catalog", () => ({
  getPublishState: vi.fn(() => null),
  publishCharacter: vi.fn(),
  subscribePublished: () => () => {},
  unpublishCharacter: vi.fn(),
  shareLinkForCid: (cid: string) => `https://example.invalid/#${cid}`,
}));
vi.mock("@tik-choco/mistai/preact", () => ({
  useLlmConfig: () => ({ config: {} }),
  REASONING_EFFORT_OPTIONS: ["none"],
  buildTtsVoiceOptionValues: () => [],
  TwoPaneModelPicker: () => null,
  ChoicePicker: () => null,
}));

const KANA = /[\u3040-\u30ff]/;
const SHEET_KEYS = ["summary", "persona", "speechStyle", "likes", "relationships", "notes"] as const;

/** Text, placeholders, tooltips and accessible names must not fall back to Japanese. */
function expectNoJapanese(language: string) {
  if (language !== "ja") expect(document.body.innerHTML).not.toMatch(KANA);
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.mocked(publishCharacter).mockReset();
  vi.mocked(unpublishCharacter).mockReset();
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

  it("labels the first visit and the editor, and saves what the user typed unchanged", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const text = characterMessages[language];
    const { unmount } = render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
    expectNoJapanese(language);

    fireEvent.input(screen.getByPlaceholderText(text.newNamePlaceholder), { target: { value: "Mika $&" } });
    fireEvent.click(screen.getByRole("button", { name: firstRunMessages[language].create }));
    expect(await screen.findByRole("heading", { name: "Mika $&" })).toBeTruthy();
    for (const label of [text.autosave, text.delete, text.publish, text.shareLinkOnly, text.noEvaluation, text.interviewHint, text.noDescription]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    for (const key of SHEET_KEYS) {
      expect(screen.getByText(text[`field_${key}`])).toBeTruthy();
      expect(screen.getByRole("button", { name: text.improveField.replace("{field}", text[`field_${key}`]) })).toBeTruthy();
    }
    expectNoJapanese(language);

    fireEvent.input(screen.getByPlaceholderText(text.placeholder_persona), { target: { value: "Calm 静か" } });
    unmount();
    const saved = listCharacters()[0];
    expect(saved.sheet).toEqual({ ...saved.sheet, name: "Mika $&", summary: "", persona: "Calm 静か", notes: "" });
  });

  it("explains in the confirmation that deleting also stops sharing", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const text = characterMessages[language];
    const { id } = createCharacter("Mika $&");
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const question = text.deleteConfirm.replace("{name}", () => "Mika $&");
    const states = [
      [null, null],
      ["public", text.unpublish],
      ["unlisted", text.stopSharing],
    ] as const;
    try {
      for (const [visibility, stop] of states) {
        vi.mocked(getPublishState).mockReturnValue(
          visibility && { characterId: id, visibility, cid: "dummy-cid", publishedAt: 1, updatedAt: 1 });
        const { unmount } = render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
        if (stop) expect(await screen.findByRole("button", { name: stop })).toBeTruthy();
        fireEvent.click(await screen.findByRole("button", { name: text.delete }));
        expect(confirm).toHaveBeenLastCalledWith(
          stop ? `${question}\n\n${text.deleteConfirmShared}` : question);
        expect(getCharacter(id)).toBeTruthy();
        expect(unpublishCharacter).not.toHaveBeenCalled();
        expectNoJapanese(language);
        unmount();
      }
    } finally {
      vi.mocked(getPublishState).mockReturnValue(null);
      vi.unstubAllGlobals();
    }
  });

  it("keeps a shared character until sharing has stopped, and lets the user retry", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const text = characterMessages[language];
    const { id } = createCharacter("Mika $&");
    vi.stubGlobal("confirm", () => true);
    vi.mocked(getPublishState).mockReturnValue(
      { characterId: id, visibility: "public", cid: "dummy-cid", publishedAt: 1, updatedAt: 1 });
    vi.mocked(unpublishCharacter).mockRejectedValueOnce(new Error("offline"));
    try {
      render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
      const deleteButton = () => screen.getByRole<HTMLButtonElement>("button", { name: text.delete });
      fireEvent.input(await screen.findByPlaceholderText(text.placeholder_persona), { target: { value: "Calm" } });
      fireEvent.click(deleteButton());
      const error = text.deleteShareError.replace("{name}", () => "Mika $&").replace("{error}", "offline");
      expect((await screen.findByRole("alert")).textContent).toBe(error);
      expect(getCharacter(id)).toBeTruthy();
      expectNoJapanese(language);
      // The edit made just before the failed delete is still saved.
      await waitFor(() => expect(getCharacter(id)?.sheet.persona).toBe("Calm"), { timeout: 2000 });

      let stopped!: () => void;
      vi.mocked(unpublishCharacter).mockReturnValueOnce(new Promise((resolve) => { stopped = resolve; }));
      fireEvent.click(deleteButton());
      await waitFor(() => expect(deleteButton().disabled).toBe(true));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(unpublishCharacter).toHaveBeenLastCalledWith(id);
      expect(getCharacter(id)).toBeTruthy();

      await act(async () => stopped());
      await waitFor(() => expect(getCharacter(id)).toBeUndefined());
      expect(screen.queryByRole("button", { name: text.delete })).toBeNull();
    } finally {
      vi.mocked(getPublishState).mockReturnValue(null);
      vi.unstubAllGlobals();
    }
  });

  it("keeps showing a character as public until it is link-only, and lets the user retry", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const text = characterMessages[language];
    const { id } = createCharacter("Mika");
    const state = { characterId: id, visibility: "public", cid: "dummy-cid", publishedAt: 1, updatedAt: 1 } as const;
    vi.mocked(getPublishState).mockReturnValue(state);
    vi.mocked(publishCharacter).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...state, visibility: "unlisted", cid: "link-cid" });
    try {
      render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
      fireEvent.click(await screen.findByRole("button", { name: text.makeLinkOnly }));
      expect(await screen.findByText(text.shareError.replace("{error}", "offline"))).toBeTruthy();
      expect(screen.getByText(text.published)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: text.makeLinkOnly }));
      expect(await screen.findByText(text.sharedLinkOnly)).toBeTruthy();
      expect(publishCharacter).toHaveBeenLastCalledWith(id, "unlisted");
      expect(screen.getByDisplayValue("https://example.invalid/#link-cid")).toBeTruthy();
      expect(screen.queryByText(text.shareError.replace("{error}", "offline"))).toBeNull();
    } finally {
      vi.mocked(getPublishState).mockReturnValue(null);
    }
  });

  it("labels evaluation results and unnamed or missing entries", async () => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    const text = characterMessages[language];
    const character = createCharacter("Mika");
    saveCharacter({ ...character, sheet: { ...character.sheet, name: "" }, worldId: "missing-world" });
    localStorage.setItem("tc-town:worlds", JSON.stringify([{ id: "w", name: "", description: "", createdAt: "", updatedAt: "" }]));
    localStorage.setItem("tc-town:character-evaluations", JSON.stringify({ [character.id]: [{
      id: "e", characterId: character.id, evaluatedAt: 1, fillRate: 40, overallScore: 64, notes: "ok", suggestions: ["Add a hobby"],
      scores: Object.fromEntries(CHARACTER_AXES.map((axis) => [axis.key, 4])),
    }] }));
    render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);

    expect(await screen.findByRole("heading", { name: text.unnamed })).toBeTruthy();
    expect(screen.getByRole("option", { name: text.unknownWorld })).toBeTruthy();
    expect(screen.getByRole("option", { name: worldMessages[language].unnamed })).toBeTruthy();
    expect(screen.getByText(text.suggestions)).toBeTruthy();
    const axes: Record<string, string> = axisMessages[language];
    for (const { key } of CHARACTER_AXES) {
      expect(document.querySelector(`[title="${axes[`${key}_rubric`]}"]`)?.textContent).toContain(axes[key]);
    }
    expectNoJapanese(language);
  });
});

it("deletes a character that isn't shared right away", async () => {
  const text = characterMessages.en;
  vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language: "en" });
  const { id } = createCharacter("Mika");
  vi.stubGlobal("confirm", () => true);
  try {
    render(<AppSettingsProvider><CharactersView /></AppSettingsProvider>);
    fireEvent.click(await screen.findByRole("button", { name: text.delete }));
    expect(getCharacter(id)).toBeUndefined();
    expect(unpublishCharacter).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows the same Japanese evaluation axes that the judge is given", () => {
  const axes: Record<string, string> = axisMessages.ja;
  for (const { key, label, rubric } of CHARACTER_AXES) {
    expect([axes[key], axes[`${key}_rubric`]]).toEqual([label, rubric]);
  }
});

// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { AppSettingsProvider, useAppSettings } from "../hooks/useAppSettings";
import messages from "../i18n/catalog.json";
import { aiMessages } from "../i18n/ai";
import characterMessages from "../i18n/characters.json";
import firstRunMessages from "../i18n/firstRun.json";
import navigationMessages from "../i18n/navigation.json";
import { LANGUAGES, saveAppSettings, type Language } from "../lib/appSettings";
import { connectCatalog, fetchAndImportCatalogCid, listCatalogEntries } from "../lib/catalog";
import { createCharacter, listCharacters } from "../lib/characterStorage";
import { getSession, listSessions } from "../lib/conversation";
import { requestOnboarding } from "../lib/onboarding";
import { requestChatCompletion } from "../lib/llm";
import * as plaza from "../lib/plaza";

vi.mock("../lib/catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/catalog")>(),
  connectCatalog: vi.fn(),
  disconnectCatalog: vi.fn(),
  listCatalogEntries: vi.fn(() => []),
  fetchAndImportCatalogCid: vi.fn(),
  fetchCatalogPayload: vi.fn().mockResolvedValue(null),
}));
vi.mock("../crypto/didIdentity", () => ({ ensureDidIdentity: async () => ({ did: "local" }) }));
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("@tik-choco/mistai/preact", async (importOriginal) => ({
  ...await importOriginal(),
  useRoomProviders: () => {},
  useLlmConfig: () => ({ config: { providers: [] } }),
}));
vi.mock("../lib/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/llm")>(),
  requestChatCompletion: vi.fn(),
}));

beforeEach(() => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["ja"]);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it.each([
  ["ja", "会話する", "会話"],
  ["en", "Talk", "Conversation"],
  ["zh-CN", "开始对话", "对话"],
] as const)("opens an empty Chat with the selected saved character in %s", async (language, talk, chat) => {
  saveAppSettings({ language, theme: "light" });
  createCharacter("First character");
  const second = createCharacter("Second character");

  render(<AppSettingsProvider><App /></AppSettingsProvider>);
  fireEvent.click(screen.getByRole("button", { name: /Second character/ }));
  const action = screen.getByRole<HTMLButtonElement>("button", { name: talk, exact: true });
  expect(action.tagName).toBe("BUTTON");
  expect(action.disabled).toBe(false);
  expect(action.tabIndex).toBe(0);
  action.focus();
  expect(document.activeElement).toBe(action);
  fireEvent.click(action);

  expect(within(screen.getByRole("navigation")).getByRole("button", { name: chat, exact: true })
    .getAttribute("aria-current")).toBe("page");
  expect(await screen.findByRole("button", { name: "Second character" })).toBeTruthy();
  const sessions = listSessions();
  expect(sessions).toHaveLength(1);
  expect(sessions[0].participantIds).toEqual([second.id]);
  expect((await getSession(sessions[0].id))?.transcript).toEqual([]);
  expect(requestChatCompletion).not.toHaveBeenCalled();
});

it("opens character creation from the welcome guide while Plaza connects", async () => {
  expect(localStorage.length).toBe(0);
  vi.mocked(connectCatalog).mockReturnValue(new Promise(() => {}));

  const { unmount } = render(<AppSettingsProvider><App /></AppSettingsProvider>);
  const guide = within(screen.getByRole("dialog"));
  fireEvent.click(guide.getByRole("button", { name: "キャラクターを作る" }));

  const name = guide.getByRole("textbox", { name: "キャラクターの名前" });
  expect(document.activeElement).toBe(name);
  fireEvent.input(name, { target: { value: "First character" } });
  fireEvent.submit(guide.getByRole("button", { name: "作成", exact: true }).closest("form")!);

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(screen.getByRole("navigation")).getByRole("button", { name: "キャラクター" })
    .getAttribute("aria-current")).toBe("page");

  unmount();
  render(<AppSettingsProvider><App /></AppSettingsProvider>);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: /First character/ })).toBeTruthy();
});

it.each([
  ["ja", "loading", "作成", "click"],
  ["en", "populated", "Create", "Enter"],
  ["zh-CN", "failed", "创建", "click"],
] as const)("opens first character creation in %s with catalog %s", async (language, state, createLabel, activation) => {
  expect(localStorage.length).toBe(0);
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
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: firstRunMessages[language].close }));
  if (state === "populated") expect(await screen.findByText("Public character")).toBeTruthy();
  if (state === "failed") expect(await screen.findByText(messages[language].joinError)).toBeTruthy();

  const startPanel = container.querySelector<HTMLElement>(".cat-start")!;
  const firstActions = within(startPanel);
  const activity = screen.getByRole("heading", { name: messages[language].activity });
  expect(startPanel.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const shortcut = firstActions.getByRole<HTMLButtonElement>("button", { name: messages[language].createCharacter });
  expect(firstActions.getByText(messages[language].firstCharacter)).toBeTruthy();
  expect(shortcut.disabled).toBe(false);
  expect(shortcut.tabIndex).toBe(0);
  const sample = firstActions.getByRole("button", { name: messages[language].sampleAction });
  fireEvent.click(sample);
  expect(screen.getByRole("region", { name: messages[language].sampleAction })).toBeTruthy();
  fireEvent.click(sample);
  fireEvent.click(shortcut);

  const name = screen.getByPlaceholderText(characterMessages[language].newNamePlaceholder);
  await waitFor(() => expect(document.activeElement).toBe(name));
  const create = screen.getByRole<HTMLButtonElement>("button", { name: createLabel, exact: true });
  fireEvent.input(name, { target: { value: "   " } });
  expect(create.disabled).toBe(true);
  fireEvent.click(create);
  fireEvent.keyDown(name, { key: "Enter" });
  expect(listCharacters()).toHaveLength(0);

  fireEvent.input(name, { target: { value: "Local character" } });
  expect(create.disabled).toBe(false);
  fireEvent.keyDown(name, { key: "Enter", isComposing: true });
  expect(listCharacters()).toHaveLength(0);
  if (activation === "click") fireEvent.click(create);
  else fireEvent.keyDown(name, { key: "Enter" });

  expect(listCharacters().map(({ sheet }) => sheet.name)).toEqual(["Local character"]);
  expect(screen.getByRole("button", { name: /Local character/ }).classList.contains("is-active")).toBe(true);
  expect(requestChatCompletion).not.toHaveBeenCalled();

  fireEvent.click(within(screen.getByRole("navigation")).getByRole("button", {
    name: navigationMessages[language].catalog,
  }));
  expect(container.querySelector(".cat-start")).toBeNull();
  expect(screen.queryByRole("button", { name: messages[language].sampleAction })).toBeNull();
  expect(screen.getByRole("heading", { name: messages[language].activity })).toBeTruthy();
  expect(screen.getByRole("heading", { name: messages[language].directory })).toBeTruthy();
});

it.each([
  ["ja", "ひろば", "ひろばの様子", "メンバー入れ替え", "みんなのキャラ", "共有リンクから取り込み", "公開プロフィール"],
  ["en", "Plaza", "Plaza activity", "Swap members", "Community characters", "Import from a share link", "Public profile"],
  ["zh-CN", "广场", "广场动态", "更换成员", "大家的角色", "从分享链接导入", "公开资料"],
] as const)("shows first-visit Plaza labels and actions in %s", async (
  language, title, activity, swap, directory, importLabel, profile,
) => {
  expect(listCharacters()).toEqual([]);
  saveAppSettings({ language, theme: "light" });
  vi.mocked(connectCatalog).mockResolvedValue(undefined);
  const actor: plaza.PlazaActor = {
    key: "first", name: "First visitor", summary: "", personaPrompt: "",
    origin: "hiroba", avatar: null,
  };
  vi.spyOn(plaza, "preparePlazaActors")
    .mockResolvedValueOnce([actor])
    .mockResolvedValueOnce([{ ...actor, key: "second", name: "Second visitor" }]);

  render(<AppSettingsProvider><App /></AppSettingsProvider>);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: firstRunMessages[language].close }));

  const main = within(screen.getByRole("main"));
  expect(document.documentElement.lang).toBe(language);
  expect(await main.findByText(messages[language].connected)).toBeTruthy();
  expect(main.getByRole("heading", { level: 2, name: title })).toBeTruthy();
  expect(main.getByRole("heading", { level: 3, name: activity })).toBeTruthy();
  expect(main.queryByText(aiMessages(language).plazaNeedsCharacters)).toBeNull();
  expect(main.queryByText(aiMessages(language).plazaNeedsModel)).toBeNull();
  expect(main.getByRole("heading", { level: 3, name: directory })).toBeTruthy();
  await main.findByRole("button", { name: "First visitor" });
  fireEvent.click(main.getByRole("button", {
    name: swap,
    exact: true,
    description: messages[language].shuffleMembersHint,
  }));
  expect(await main.findByRole("button", { name: "Second visitor" })).toBeTruthy();
  expect(main.queryByRole("button", { name: "First visitor" })).toBeNull();
  expect(main.getByText(importLabel).closest("summary")).toBeTruthy();
  expect(main.getByText(profile).closest("summary")).toBeTruthy();
  expect(main.getByRole("button", { name: messages[language].sampleAction })).toBeTruthy();
  expect(main.getAllByRole("button", { name: messages[language].createCharacter }).length).toBeGreaterThan(0);
});

describe.each(["plaza", "guide"] as const)("sample conversation from the %s", (entry) => {
  it.each(LANGUAGES)("creates a character after the sample offline in %s", async (language) => {
    expect(localStorage.length).toBe(0);
    if (language !== "ja") saveAppSettings({ language, theme: "light" });
    vi.mocked(connectCatalog).mockRejectedValue(new Error("offline"));

    const { unmount } = render(<AppSettingsProvider><App /></AppSettingsProvider>);
    const copy = messages[language];
    const guide = within(screen.getByRole("dialog"));
    if (entry === "plaza") {
      fireEvent.click(guide.getByRole("button", { name: firstRunMessages[language].close }));
      expect(screen.queryByText(copy.sampleGreeting)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: copy.sampleAction }));
    } else {
      const action = guide.getByRole("button", { name: copy.sampleAction });
      expect(action.tabIndex).toBe(0);
      action.focus();
      fireEvent.click(action);
    }

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText(copy.joinError)).toBeTruthy();
    const sample = within(screen.getByRole("region", { name: copy.sampleAction }));
    expect(sample.getByText(copy.sampleGreeting)).toBeTruthy();
    expect(sample.queryByRole("button", { name: copy.sampleCreateOwn })).toBeNull();

    const reply = sample.getByRole("button", { name: copy.sampleGardenReply });
    if (entry === "guide") await waitFor(() => expect(document.activeElement).toBe(reply));
    fireEvent.click(reply);
    expect(sample.getByRole("status").textContent).toBe(copy.sampleGardenResponse);
    fireEvent.click(sample.getByRole("button", { name: copy.sampleFountainReply }));
    expect(sample.getByRole("status").textContent).toBe(copy.sampleFountainResponse);
    expect(requestChatCompletion).not.toHaveBeenCalled();
    expect(listCharacters()).toEqual([]);

    expect(sample.getByText(copy.sampleCreateHint)).toBeTruthy();
    fireEvent.click(sample.getByRole("button", { name: copy.sampleCreateOwn }));
    const name = screen.getByPlaceholderText(characterMessages[language].newNamePlaceholder);
    await waitFor(() => expect(document.activeElement).toBe(name));
    fireEvent.input(name, { target: { value: "Local character" } });
    fireEvent.keyDown(name, { key: "Enter" });

    unmount();
    render(<AppSettingsProvider><App /></AppSettingsProvider>);
    expect(screen.getAllByText("Local character", { exact: true }).length).toBeGreaterThan(0);
  });
});

it("omits the sample creation action when a character already exists", async () => {
  createCharacter("Local character");
  vi.mocked(connectCatalog).mockRejectedValue(new Error("offline"));

  render(<AppSettingsProvider><App /></AppSettingsProvider>);
  act(() => requestOnboarding());
  const copy = messages.ja;
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: copy.sampleAction }));

  await screen.findByText(copy.joinError);
  const sample = within(screen.getByRole("region", { name: copy.sampleAction }));
  fireEvent.click(sample.getByRole("button", { name: copy.sampleGardenReply }));
  expect(sample.getByRole("status").textContent).toBe(copy.sampleGardenResponse);
  expect(sample.queryByRole("button", { name: copy.sampleCreateOwn })).toBeNull();
});

it("keeps a catalog share link recoverable until import succeeds", async () => {
  history.replaceState(null, "", "/town/?lang=ja#catalog=local-share");
  vi.mocked(connectCatalog).mockReturnValue(new Promise(() => {}));
  let rejectImport!: (error: Error) => void;
  const importCatalog = vi.mocked(fetchAndImportCatalogCid);
  importCatalog.mockReturnValueOnce(new Promise((_, reject) => { rejectImport = reject; }));
  const { unmount } = render(<AppSettingsProvider><App /></AppSettingsProvider>);

  expect(screen.getByRole("button", { name: "ひろば" }).getAttribute("aria-current")).toBe("page");
  const share = messages.ja;
  const input = await screen.findByRole<HTMLInputElement>("textbox", { name: share.shareLinkPlaceholder });
  expect(input.value).toBe("local-share");
  expect(importCatalog).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: share.importCharacter }));
  await waitFor(() => expect(importCatalog).toHaveBeenCalledExactlyOnceWith("local-share"));
  expect(location.hash).toBe("#catalog=local-share");
  await act(() => rejectImport(new Error("offline")));
  expect(await screen.findByText(messages.ja.shareImportError)).toBeTruthy();
  expect(location.hash).toBe("#catalog=local-share");
  expect(importCatalog).toHaveBeenCalledTimes(1);

  unmount();
  importCatalog.mockClear();
  importCatalog.mockResolvedValueOnce({ name: "Shared character", missingVrm: false, vrmBlocked: false, characterId: "imported" });
  render(<AppSettingsProvider><App /></AppSettingsProvider>);

  const importButton = await screen.findByRole("button", { name: share.importCharacter });
  expect(importCatalog).not.toHaveBeenCalled();
  fireEvent.click(importButton);
  expect(await screen.findByText("「Shared character」を取り込みました")).toBeTruthy();
  expect(importCatalog).toHaveBeenCalledExactlyOnceWith("local-share");
  expect(location.hash).toBe("");
  expect(location.pathname + location.search).toBe("/town/?lang=ja");
});

it("updates all navigation names when the app language changes", async () => {
  vi.mocked(connectCatalog).mockReturnValue(new Promise(() => {}));
  let setLanguage!: (language: Language) => void;
  function LanguageControl() {
    setLanguage = useAppSettings().setLanguage;
    return null;
  }

  render(<AppSettingsProvider><LanguageControl /><App /></AppSettingsProvider>);
  fireEvent.click(screen.getByRole("button", { name: "閉じる" }));

  const nav = within(screen.getByRole("navigation"));
  for (const [language, labels] of [
    ["ja", ["キャラクター", "世界観", "ひろば", "会話", "通話", "設定"]],
    ["en", ["Characters", "Worlds", "Plaza", "Conversation", "Voice Calls", "Settings"]],
    ["zh-CN", ["角色", "世界观", "广场", "对话", "通话", "设置"]],
    ["zh-TW", ["角色", "世界觀", "廣場", "對話", "通話", "設定"]],
  ] as const) {
    await act(() => setLanguage(language));
    expect(document.documentElement.lang).toBe(language);
    expect(nav.getAllByRole("button")).toEqual(labels.map(name => nav.getByRole("button", { name })));
  }

  await act(() => setLanguage("en"));
  const main = within(screen.getByRole("main"));
  const plaza = nav.getByRole("button", { name: "Plaza" });
  fireEvent.click(plaza);
  expect(plaza.getAttribute("aria-current")).toBe("page");
  expect(main.getByRole("button", { name: "Create a character" })).toBeTruthy();

  const conversation = nav.getByRole("button", { name: "Conversation" });
  fireEvent.click(conversation);
  expect(conversation.getAttribute("aria-current")).toBe("page");
  expect(main.getByText("No conversations yet")).toBeTruthy();
});

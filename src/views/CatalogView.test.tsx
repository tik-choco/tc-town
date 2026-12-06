// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import catalogMessages from "../i18n/catalog.json";
import { LANGUAGES, loadAppSettings, type Language } from "../lib/appSettings";
import { connectCatalog, disconnectCatalog, fetchAndImportCatalogCid, parseCatalogShareInput, publishCharacter, setCatalogProfile, shareLinkForCid } from "../lib/catalog";
import { subscribeNavigationRequests } from "../lib/navigation";
import { CatalogView, setPendingCatalogShareCid } from "./CatalogView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock(import("../lib/catalog"), async (importOriginal) => ({
  ...await importOriginal(),
  connectCatalog: vi.fn(),
  disconnectCatalog: vi.fn(),
  fetchAndImportCatalogCid: vi.fn(),
  publishCharacter: vi.fn(),
  setCatalogProfile: vi.fn(),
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
vi.mock("../lib/plaza", () => ({
  preparePlazaActors: async () => [],
  hasConfiguredLlmProfile: () => false,
  startPlazaTalk: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function renderView(language: Language) {
  vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
  return render(<AppSettingsProvider><CatalogView /></AppSettingsProvider>);
}

it.each([
  ["en", "Community characters", "Import from a share link", "Public profile"],
  ["zh-CN", "大家的角色", "从分享链接导入", "公开资料"],
] as const)("localizes all three catalog panels in %s", async (language, directory, share, profile) => {
  vi.mocked(connectCatalog).mockResolvedValue(undefined);
  const { container } = renderView(language);

  expect(await screen.findByRole("heading", { name: directory })).toBeTruthy();
  expect(screen.getByText(share, { selector: "summary span" })).toBeTruthy();
  expect(screen.getByText(profile, { selector: "summary span" })).toBeTruthy();
  expect(container.textContent).not.toMatch(/みんなのキャラ|共有リンクから取り込み|公開プロフィール/);
  expect(screen.getByPlaceholderText(catalogMessages[language].shareLinkPlaceholder)).toBeTruthy();
  expect(screen.getByPlaceholderText(catalogMessages[language].profilePlaceholder)).toBeTruthy();
});

it.each([
  ["en", "#catalog="],
  ["zh-CN", "#catalog=garbage%20text"],
  ["ja", "#catalog=%E0%A4"],
] as const)("offers recovery in %s for a malformed share hash", async (language, hash) => {
  const messages = catalogMessages[language];
  vi.mocked(connectCatalog).mockResolvedValue(undefined);
  setPendingCatalogShareCid(parseCatalogShareInput(hash));
  renderView(language);

  expect((await screen.findByRole("alert")).textContent).toBe(messages.invalidShareLink);
  const input = screen.getByRole("textbox", { name: messages.shareLinkPlaceholder });
  expect(document.activeElement).toBe(input);
  expect(fetchAndImportCatalogCid).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: messages.browseCommunity }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: messages.directory }));
});

it("opens share recovery when a deep-link import fails", async () => {
  const messages = catalogMessages.en;
  vi.mocked(connectCatalog).mockResolvedValue(undefined);
  vi.mocked(fetchAndImportCatalogCid).mockRejectedValueOnce(new Error("Import failed"));
  setPendingCatalogShareCid(parseCatalogShareInput("#catalog=bafy123abc"));
  renderView("en");

  expect((await screen.findByRole("alert")).textContent).toBe(messages.shareImportError);
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: messages.shareLinkPlaceholder });
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("bafy123abc");
  expect(fetchAndImportCatalogCid).toHaveBeenCalledWith("bafy123abc");
  expect(screen.getByRole("button", { name: messages.browseCommunity })).toBeTruthy();
});

it("announces share import results and keeps the chat button outside the live region", async () => {
  const messages = catalogMessages.en;
  vi.mocked(connectCatalog).mockResolvedValue(undefined);
  vi.mocked(fetchAndImportCatalogCid)
    .mockResolvedValueOnce({ name: "Test character", characterId: "character", missingVrm: false, vrmBlocked: false })
    .mockRejectedValueOnce(new Error("Import failed"));
  renderView("en");

  const summary = screen.getByText(messages.importFromShareLink, { selector: "summary span" });
  const details = summary.closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  const panel = within(details);
  const status = panel.getByRole("status");
  fireEvent.input(panel.getByPlaceholderText(messages.shareLinkPlaceholder), {
    target: { value: shareLinkForCid("bafy123abc") },
  });
  const importButton = panel.getByRole("button", { name: messages.importCharacter });
  fireEvent.click(importButton);

  expect(fetchAndImportCatalogCid).toHaveBeenCalledWith("bafy123abc");
  expect(await panel.findByText(messages.importSuccess.replace("{name}", "Test character"))).toBe(status);
  expect(panel.getByRole("button", { name: messages.startChat })).toBeTruthy();
  expect(within(status).queryByRole("button")).toBeNull();

  fireEvent.click(importButton);
  expect((await panel.findByRole("alert")).textContent).toBe(messages.shareImportError);
  expect(document.activeElement).toBe(panel.getByRole("textbox", { name: messages.shareLinkPlaceholder }));
});

describe.each(LANGUAGES)("CatalogView (%s)", (language) => {
  const messages = catalogMessages[language];

  it("describes public attribution and only saves the profile when edited", async () => {
    vi.useFakeTimers();
    vi.mocked(connectCatalog).mockResolvedValue(undefined);
    renderView(language);
    await act(async () => {});

    const summary = screen.getByText(messages.publicProfile, { selector: "summary span" });
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const input = within(details).getByRole<HTMLInputElement>("textbox", {
      name: messages.profilePlaceholder,
      description: messages.profileHint,
    });
    expect(setCatalogProfile).not.toHaveBeenCalled();
    expect(publishCharacter).not.toHaveBeenCalled();

    fireEvent.input(input, { target: { value: "New name" } });
    expect(input.value).toBe("New name");
    expect(setCatalogProfile).not.toHaveBeenCalled();
    expect(publishCharacter).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(setCatalogProfile).toHaveBeenCalledExactlyOnceWith({ displayName: "New name" });
    expect(publishCharacter).not.toHaveBeenCalled();
    expect(connectCatalog).toHaveBeenCalledTimes(1);
  });

  it("describes the input with a generated share-link example", async () => {
    vi.mocked(connectCatalog).mockResolvedValue(undefined);
    renderView(language);
    await screen.findByText(messages.empty);
    const input = screen.getByPlaceholderText(messages.shareLinkPlaceholder);
    const hint = document.getElementById(input.getAttribute("aria-describedby")!);

    expect(hint?.textContent).toBe(messages.shareLinkHint.replace("{example}", shareLinkForCid("bafyexample")));
  });

  it("shows an offline notice in both panels and retries a pending join", async () => {
    vi.useFakeTimers();
    vi.mocked(connectCatalog).mockImplementation(() => new Promise(() => {}));
    renderView(language);

    const panels = [messages.activity, messages.directory].map((heading) =>
      within(screen.getByRole("heading", { name: heading }).closest("section")!),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
    for (const panel of panels) expect(panel.getByText(messages.connecting)).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    for (const panel of panels) {
      expect(panel.queryByText(messages.connecting)).toBeNull();
      expect(panel.getByText(messages.offline)).toBeTruthy();
      expect(panel.getByRole("button", { name: messages.retry })).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: messages.createCharacter })).toBeTruthy();
    expect(disconnectCatalog).toHaveBeenCalledTimes(1);

    fireEvent.click(panels[0].getByRole("button", { name: messages.retry }));
    expect(connectCatalog).toHaveBeenCalledTimes(2);
    for (const panel of panels) {
      expect(panel.getByText(messages.connecting)).toBeTruthy();
      expect(panel.queryByText(messages.offline)).toBeNull();
    }
  });

  it("clears the timeout when the join succeeds", async () => {
    vi.useFakeTimers();
    vi.mocked(connectCatalog).mockImplementation(() => new Promise((resolve) => {
      window.setTimeout(resolve, 1_000);
    }));
    renderView(language);

    const directory = screen.getByRole("heading", { name: messages.directory }).closest("section");
    expect(directory?.getAttribute("aria-busy")).toBe("true");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(directory?.getAttribute("aria-busy")).toBe("false");
    expect(screen.getByText(messages.connected).getAttribute("role")).toBe("status");
    expect(screen.getByText(messages.empty)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText(messages.connecting)).toBeNull();
    expect(screen.queryByText(messages.offline)).toBeNull();
    expect(screen.queryByRole("button", { name: messages.retry })).toBeNull();
    expect(disconnectCatalog).not.toHaveBeenCalled();
  });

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

  it("offers Mina's sample conversation when the connection fails", async () => {
    vi.mocked(connectCatalog).mockRejectedValue(new Error("Transport unavailable"));
    const fetchRequest = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    renderView(language);

    await screen.findByRole("alert");
    const sampleButton = screen.getByRole("button", { name: messages.sampleAction });
    expect(screen.queryByText(messages.sampleGreeting)).toBeNull();
    fireEvent.click(sampleButton);

    const conversation = screen.getByRole("region", { name: messages.sampleAction });
    expect(within(conversation).getByText(messages.sampleGreeting)).toBeTruthy();
    expect(within(conversation).getByRole("button", { name: messages.sampleGardenReply })).toBeTruthy();
    expect(within(conversation).getByRole("button", { name: messages.sampleFountainReply })).toBeTruthy();
    expect(connectCatalog).toHaveBeenCalledTimes(1);
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it("invites the user to create their own character after a sample reply", async () => {
    vi.mocked(connectCatalog).mockRejectedValue(new Error("Transport unavailable"));
    const navigation = vi.fn();
    const unsubscribe = subscribeNavigationRequests(navigation);
    renderView(language);

    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: messages.sampleAction }));
    const conversation = within(screen.getByRole("region", { name: messages.sampleAction }));
    expect(conversation.queryByRole("button", { name: messages.sampleCreateOwn })).toBeNull();

    fireEvent.click(conversation.getByRole("button", { name: messages.sampleFountainReply }));
    expect(conversation.getByText(messages.sampleCreateHint)).toBeTruthy();
    fireEvent.click(conversation.getByRole("button", { name: messages.sampleCreateOwn }));
    expect(navigation).toHaveBeenCalledExactlyOnceWith("characters", { focusCharacterName: true });
    unsubscribe();
  });
});

// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiMessages } from "../i18n/ai";
import chatMessages from "../i18n/chat.json";
import axisMessages from "../i18n/evaluationAxes.json";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES, saveAppSettings } from "../lib/appSettings";
import { createCharacter } from "../lib/characterStorage";
import { DEFAULT_SESSION_TITLE, getSession, listSessions, saveSession } from "../lib/conversation";
import { CONVERSATION_AXES } from "../lib/evaluation";
import { requestChatCompletion } from "../lib/llm";
import { subscribeNavigationRequests } from "../lib/navigation";
import { ChatView } from "./ChatView";

vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../lib/llm", () => ({ requestChatCompletion: vi.fn() }));
vi.mock("../components/CharacterAvatar", () => ({ CharacterAvatar: () => null }));
vi.mock("../lib/mistClient", () => {
  const kv = new Map<string, Uint8Array>();
  return {
    getNode: async () => ({}),
    storage_kv_get: async (key: string) => kv.get(key),
    storage_kv_set: async (key: string, value: Uint8Array) => { kv.set(key, value); },
    storage_kv_delete: async (key: string) => { kv.delete(key); },
  };
});

const KANA = /[\u3040-\u30ff]/;

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe.each(LANGUAGES)("ChatView (%s)", (language) => {
  it.each([false, true])("offers the next step with no model (has character: %s)", (hasCharacter) => {
    saveAppSettings({ theme: "light", language });
    if (hasCharacter) createCharacter("Test character");

    const messages = aiMessages(language);
    const navigate = vi.fn();
    const unsubscribe = subscribeNavigationRequests(navigate);
    try {
      render(<ChatView />);
      expect(screen.getByText(hasCharacter ? messages.noModel : messages.chatNeedsCharacter)).toBeTruthy();
      const name = hasCharacter ? messages.settings : firstRunMessages[language].createCharacter;
      fireEvent.click(screen.getByRole("button", { name }));

      if (hasCharacter) {
        expect(navigate).toHaveBeenCalledExactlyOnceWith("settings");
      } else {
        expect(navigate).toHaveBeenCalledExactlyOnceWith("characters", { focusCharacterName: true });
      }
    } finally {
      unsubscribe();
    }
  });

  it("labels the list, its empty state and row actions without changing stored titles", async () => {
    saveAppSettings({ theme: "light", language });
    const text = chatMessages[language];
    render(<ChatView />);
    const sidebar = within(screen.getByRole("complementary"));
    expect(sidebar.getByText(text.title)).toBeTruthy();
    expect(sidebar.getByText(text.empty)).toBeTruthy();
    if (language !== "ja") expect(document.body.innerHTML).not.toMatch(KANA);

    fireEvent.click(sidebar.getByRole("button", { name: text.newConversation }));
    expect(await screen.findByPlaceholderText(text.inputPlaceholder)).toBeTruthy();
    expect(sidebar.getByText(text.newConversation)).toBeTruthy();
    expect(sidebar.getByText(text.participantCount.replace("{count}", "0"))).toBeTruthy();
    expect(sidebar.getByRole("button", { name: text.delete })).toBeTruthy();
    expect(screen.getByRole("button", { name: text.send })).toBeTruthy();
    if (language !== "ja") expect(document.body.innerHTML).not.toMatch(KANA);

    // Saving the translated automatic title unchanged keeps the stored one.
    fireEvent.click(sidebar.getByRole("button", { name: text.rename }));
    expect((sidebar.getByRole("textbox", { name: text.conversationName }) as HTMLInputElement).value).toBe(text.newConversation);
    expect(sidebar.getByRole("button", { name: text.cancel })).toBeTruthy();
    fireEvent.click(sidebar.getByRole("button", { name: text.save }));
    expect(listSessions()[0].title).toBe(DEFAULT_SESSION_TITLE);

    fireEvent.click(sidebar.getByRole("button", { name: text.rename }));
    fireEvent.input(sidebar.getByRole("textbox"), { target: { value: "Harbor $&" } });
    fireEvent.click(sidebar.getByRole("button", { name: text.save }));
    expect(sidebar.getByText("Harbor $&")).toBeTruthy();
    expect(listSessions()[0].title).toBe("Harbor $&");
  });

  it("labels the room, evaluation results and evaluation failure", async () => {
    saveAppSettings({ theme: "light", language });
    const text = chatMessages[language];
    const character = createCharacter("Test character");
    const id = `dummy-session-${language}`;
    saveSession({
      id, title: "Harbor", participantIds: [character.id], createdAt: 1, updatedAt: 1,
      transcript: [
        { id: "1", speakerId: "user", text: "Hello", timestamp: 1 },
        { id: "2", speakerId: "removed", text: "Hi", timestamp: 2, latencyMs: 1500 },
      ],
    });
    // Transcripts are written asynchronously; open the view once it is stored.
    await vi.waitFor(async () => expect((await getSession(id))?.transcript).toHaveLength(2));
    render(<ChatView />);
    // Load inside act() so the per-session reset of the evaluation panel has also run.
    await act(async () => { await getSession(id); });
    expect(screen.getByText(text.user)).toBeTruthy();
    expect(screen.getByText(text.unknown)).toBeTruthy();
    expect(screen.getByRole("button", { name: text.learn }).title).toBe(text.learnHint);
    expect(screen.getByRole("button", { name: text.auto }).title).toBe(text.autoNeedsTwo);

    fireEvent.click(screen.getByRole("button", { name: text.evaluate }));
    expect(screen.getByText(text.noEvaluation)).toBeTruthy();

    vi.mocked(requestChatCompletion).mockRejectedValueOnce(new Error("dummy failure"));
    fireEvent.click(screen.getByRole("button", { name: text.runEvaluation }));
    expect(await screen.findByText(text.evaluationError.replace("{error}", "dummy failure"))).toBeTruthy();

    const scores = Object.fromEntries(CONVERSATION_AXES.map((axis) => [axis.key, 4]));
    vi.mocked(requestChatCompletion).mockResolvedValueOnce(JSON.stringify({ ...scores, notes: "ok" }));
    fireEvent.click(screen.getByRole("button", { name: text.runEvaluation }));
    await waitFor(() => expect(screen.getByText(text.averageScore.replace("{score}", "4.0"))).toBeTruthy());
    expect(screen.getByText(text.averageLatency.replace("{seconds}", "1.5"))).toBeTruthy();
    const axes: Record<string, string> = axisMessages[language];
    for (const { key } of CONVERSATION_AXES) {
      expect(screen.getByText(axes[key]).closest("li")?.title).toBe(axes[`${key}_rubric`]);
    }
    if (language !== "ja") expect(document.body.innerHTML).not.toMatch(KANA);
  });
});

it("shows the same Japanese evaluation axes that the judge is given", () => {
  const axes: Record<string, string> = axisMessages.ja;
  for (const { key, label, rubric } of CONVERSATION_AXES) {
    expect([axes[key], axes[`${key}_rubric`]]).toEqual([label, rubric]);
  }
});

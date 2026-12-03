// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiMessages } from "../i18n/ai";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { listCharacters } from "../lib/characterStorage";
import { subscribeNavigationRequests } from "../lib/navigation";
import { DEFAULT_LLM_PROFILE_ID, emptyCharacterSheet } from "../types";
import { VoiceView } from "./VoiceView";

vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/characterStorage", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../components/CharacterAvatar", () => ({ CharacterAvatar: () => null }));
vi.mock("@tik-choco/mistai/llm-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tik-choco/mistai/llm-config")>()),
  resolveVoice: () => ({ baseUrl: "http://localhost", apiKey: "", model: "voice" }),
}));

const getUserMedia = vi.fn();

beforeEach(() => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.mocked(listCharacters).mockReturnValue([{
    id: "character",
    createdAt: "",
    updatedAt: "",
    avatar: null,
    llmProfileId: DEFAULT_LLM_PROFILE_ID,
    sheet: emptyCharacterSheet("Test character"),
  }]);
});

afterEach(() => {
  cleanup();
  getUserMedia.mockReset();
});

describe.each(LANGUAGES)("VoiceView microphone guidance (%s)", (language) => {
  it.each([
    ["NotAllowedError", "voiceMicDenied"],
    ["NotFoundError", "voiceMicUnavailable"],
  ] as const)("guides the user when getUserMedia fails with %s", async (errorName, key) => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    getUserMedia.mockRejectedValue(new DOMException("raw browser error", errorName));
    const messages = aiMessages(language);

    render(<VoiceView />);
    const startButton = screen.getByRole("button", { name: /通話を開始/ });
    fireEvent.click(startButton);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(messages[key]);
    expect(screen.queryByText("raw browser error")).toBeNull();
    expect((screen.getByRole("button", { name: /通話を開始/ }) as HTMLButtonElement).disabled).toBe(true);

    const navigate = vi.fn();
    const unsubscribe = subscribeNavigationRequests(navigate);
    try {
      fireEvent.click(screen.getByRole("button", { name: messages.settings }));
      expect(navigate).toHaveBeenCalledWith("settings");
    } finally {
      unsubscribe();
    }

    fireEvent.click(screen.getByRole("button", { name: messages.voiceRetry }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  });
});

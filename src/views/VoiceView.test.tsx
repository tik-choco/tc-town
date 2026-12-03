import { describe, expect, it, vi } from "vitest";
import { aiMessages } from "../i18n/ai";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { listCharacters } from "../lib/characterStorage";
import { subscribeNavigationRequests } from "../lib/navigation";
import { DEFAULT_LLM_PROFILE_ID, emptyCharacterSheet } from "../types";
import { VoiceView } from "./VoiceView";

vi.mock("preact/hooks", () => ({
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial],
}));
vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/characterStorage", { spy: true });
vi.mock("../lib/network", () => ({ rooms: {} }));

describe.each(LANGUAGES)("VoiceView (%s)", (language) => {
  it.each([false, true])("offers Settings before a call (has character: %s)", (hasCharacter) => {
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    vi.mocked(listCharacters).mockReturnValue(hasCharacter ? [{
      id: "character",
      createdAt: "",
      updatedAt: "",
      avatar: null,
      llmProfileId: DEFAULT_LLM_PROFILE_ID,
      sheet: emptyCharacterSheet("Test character"),
    }] : []);

    const messages = aiMessages(language);
    const emptyState = VoiceView().props.children;
    expect(emptyState.props.class).toBe("tc-voice-empty");
    const [guidance, button] = emptyState.props.children;
    expect(guidance.props.children).toBe(hasCharacter ? messages.voiceSetup : messages.voiceNoCharacter);
    expect(button.type).toBe("button");
    expect(button.props.children).toBe(messages.settings);

    const navigate = vi.fn();
    const unsubscribe = subscribeNavigationRequests(navigate);
    try {
      button.props.onClick();
      expect(navigate).toHaveBeenCalledWith("settings");
    } finally {
      unsubscribe();
    }
  });
});

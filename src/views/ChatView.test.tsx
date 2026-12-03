// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiMessages } from "../i18n/ai";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES, saveAppSettings } from "../lib/appSettings";
import { createCharacter } from "../lib/characterStorage";
import { subscribeNavigationRequests } from "../lib/navigation";
import { ChatView } from "./ChatView";

vi.mock("../lib/network", () => ({ rooms: {} }));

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
});

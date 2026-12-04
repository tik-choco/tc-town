// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import { saveAppSettings, type Language } from "../lib/appSettings";
import { Onboarding } from "./Onboarding";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function openOnboarding(
  language: Language = "ja",
  title = "はじめてのセットアップ",
  closeName = "閉じる",
  startName = "はじめる",
) {
  saveAppSettings({ language, theme: "light" });
  function Settings() {
    const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
    return (
      <>
        <button onClick={(event) => setTrigger(event.currentTarget)}>Open onboarding</button>
        {trigger && <Onboarding trigger={trigger} onTrySample={() => setTrigger(null)} onCreateCharacter={() => setTrigger(null)} onClose={() => setTrigger(null)} />}
      </>
    );
  }

  render(<AppSettingsProvider><Settings /></AppSettingsProvider>);
  const trigger = screen.getByRole("button", { name: "Open onboarding" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: title });
  const close = within(dialog).getByRole<HTMLButtonElement>("button", { name: closeName });
  const start = within(dialog).getByRole<HTMLButtonElement>("button", { name: startName });
  return { trigger, dialog, close, start };
}

describe("Onboarding dialog", () => {
  it.each([
    ["en", "First-time setup", "Close", "Get started", "Try a sample conversation"],
    ["zh-CN", "首次设置", "关闭", "开始", "试试示例对话"],
  ] as const)("uses localized accessible names in %s", (language, title, closeName, startName, sampleName) => {
    const { dialog, close, start } = openOnboarding(language, title, closeName, startName);
    expect(close.title).toBe(closeName);
    expect(start.disabled).toBe(false);
    expect(within(dialog).getByRole("button", { name: sampleName })).toBeTruthy();
  });

  it("moves focus inside the named modal on open", () => {
    const { dialog, close } = openOnboarding();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(close);
  });

  it("wraps Tab and Shift+Tab inside the modal", () => {
    const { close, start } = openOnboarding();
    expect(fireEvent.keyDown(close, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(start);
    expect(fireEvent.keyDown(start, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(close);
  });

  it.each(["Escape", "the close button"])("closes with %s and restores focus", (dismissal) => {
    const { trigger, dialog, close } = openOnboarding();
    if (dismissal === "Escape") {
      // Browsers dispatch cancel on a native modal dialog in response to Escape.
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
    } else {
      fireEvent.click(close);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import firstRunMessages from "../i18n/firstRun.json";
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
  setupName = "言語モデルを設定",
) {
  saveAppSettings({ language, theme: "light" });
  function Settings() {
    const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
    return (
      <>
        <button onClick={(event) => setTrigger(event.currentTarget)}>Open onboarding</button>
        {trigger && <Onboarding trigger={trigger} onTrySample={() => setTrigger(null)} onCharacterSaved={() => setTrigger(null)} onClose={() => setTrigger(null)} />}
      </>
    );
  }

  render(<AppSettingsProvider><Settings /></AppSettingsProvider>);
  const trigger = screen.getByRole("button", { name: "Open onboarding" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: title });
  const close = within(dialog).getByRole<HTMLButtonElement>("button", { name: closeName });
  const setup = within(dialog).getByRole<HTMLButtonElement>("button", { name: setupName });
  return { trigger, dialog, close, setup };
}

describe("Onboarding dialog", () => {
  it.each([
    ["ja", "はじめてのセットアップ", "閉じる", "言語モデルを設定", "おためし会話", "キャラクターを作る"],
    ["en", "First-time setup", "Close", "Set up a language model", "Try a sample conversation", "Create a character"],
    ["zh-CN", "首次设置", "关闭", "配置语言模型", "试试示例对话", "创建角色"],
  ] as const)("offers localized sample and creation actions in %s", (language, title, closeName, setupName, sampleName, createName) => {
    const { dialog, close, setup } = openOnboarding(language, title, closeName, setupName);
    expect(close.title).toBe(closeName);
    expect(setup.disabled).toBe(false);
    const { sampleDescription, createDescription, characterName } = firstRunMessages[language];
    const sample = within(dialog).getByRole<HTMLButtonElement>("button", { name: sampleName, description: sampleDescription });
    const create = within(dialog).getByRole<HTMLButtonElement>("button", { name: createName, description: createDescription });
    expect(sample.disabled).toBe(false);
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: characterName }));
  });

  it("moves focus inside the named modal on open", () => {
    const { dialog, close } = openOnboarding();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(close);
  });

  it("wraps Tab and Shift+Tab inside the modal", () => {
    const { close, setup } = openOnboarding();
    expect(fireEvent.keyDown(close, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(setup);
    expect(fireEvent.keyDown(setup, { key: "Tab" })).toBe(false);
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

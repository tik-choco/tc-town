// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import { Onboarding } from "./Onboarding";

afterEach(cleanup);

function openOnboarding() {
  function Settings() {
    const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
    return (
      <>
        <button onClick={(event) => setTrigger(event.currentTarget)}>Open onboarding</button>
        {trigger && <Onboarding trigger={trigger} onTrySample={() => setTrigger(null)} onClose={() => setTrigger(null)} />}
      </>
    );
  }

  render(<AppSettingsProvider><Settings /></AppSettingsProvider>);
  const trigger = screen.getByRole("button", { name: "Open onboarding" });
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "はじめてのセットアップ" });
  const close = within(dialog).getByRole("button", { name: "閉じる" });
  const start = within(dialog).getByRole("button", { name: "はじめる" });
  return { trigger, dialog, close, start };
}

describe("Onboarding dialog", () => {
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

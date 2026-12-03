// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/preact";
import { afterEach, expect, it, vi } from "vitest";
import { saveAppSettings } from "../lib/appSettings";
import { AppSettingsProvider, useAppSettings } from "./useAppSettings";

function LanguageDisplay() {
  return <output>{useAppSettings().language}</output>;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.removeAttribute("lang");
  vi.restoreAllMocks();
});

it.each([
  ["en-US", "en"],
  ["zh-CN", "zh-CN"],
  ["fr-FR", "ja"],
])("uses %s to select %s on first visit", (browserLanguage, expected) => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue([browserLanguage]);
  render(<AppSettingsProvider><LanguageDisplay /></AppSettingsProvider>);

  expect(screen.getByRole("status").textContent).toBe(expected);
  expect(document.documentElement.lang).toBe(expected);
});

it("uses the saved language over the browser language", () => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"]);
  saveAppSettings({ theme: "light", language: "zh-TW" });
  render(<AppSettingsProvider><LanguageDisplay /></AppSettingsProvider>);

  expect(screen.getByRole("status").textContent).toBe("zh-TW");
  expect(document.documentElement.lang).toBe("zh-TW");
});

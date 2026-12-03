/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("./index.css", import.meta.url), "utf8");

function luminance(hex: string) {
  const [red, green, blue] = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

describe.each([
  ["light", /:root\s*\{([^}]+)\}/],
  ["dark", /:root\[data-theme="dark"\]\s*\{([^}]+)\}/],
  ["system dark", /:root:not\(\[data-theme\]\)\s*\{([^}]+)\}/],
] as const)("%s theme contrast", (_, selector) => {
  const block = stylesheet.match(selector)?.[1] ?? "";
  const colors = new Map(
    Array.from(block.matchAll(/(--[\w-]+):\s*#([\da-f]{6})\s*;/gi), ([, token, hex]) => [token, hex]),
  );

  it.each([
    ...["--text-subtle", "--accent", "--danger"].flatMap(
      (text) => ["--bg", "--surface"].map((background) => [text, background] as const),
    ),
    ["--text-subtle", "--surface-2"],
    ["--text-subtle", "--surface-3"],
    ["--text-subtle", "--surface-hover"],
  ] as const)("%s on %s reaches 4.5:1", (text, background) => {
    const foregroundHex = colors.get(text);
    const backgroundHex = colors.get(background);
    expect(foregroundHex).toBeDefined();
    expect(backgroundHex).toBeDefined();
    const foreground = luminance(foregroundHex!);
    const backdrop = luminance(backgroundHex!);
    const contrast = (Math.max(foreground, backdrop) + 0.05) / (Math.min(foreground, backdrop) + 0.05);
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });
});

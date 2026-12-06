import { isValidElement, toChildArray, type ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import { aiMessages } from "../i18n/ai";
import { LANGUAGES, loadAppSettings } from "../lib/appSettings";
import { subscribeNavigationRequests } from "../lib/navigation";
import { hasConfiguredLlmProfile, type PlazaActor } from "../lib/plaza";
import { PlazaStage } from "./PlazaStage";

vi.mock("preact/hooks", () => ({
  useEffect: () => {},
  useId: () => "plaza-shuffle-hint",
  useRef: (current: unknown) => ({ current }),
  useState: vi.fn((initial: unknown) => [initial, vi.fn()]),
}));
vi.mock("../lib/appSettings", { spy: true });
vi.mock("../lib/catalog", () => ({}));
vi.mock("../lib/plaza", () => ({ hasConfiguredLlmProfile: vi.fn() }));
vi.mock("../components/CharacterAvatar", () => ({}));
vi.mock("./ChatView", () => ({}));

function* elements(children: ComponentChildren): Generator<ReturnType<typeof PlazaStage>> {
  for (const child of toChildArray(children)) {
    if (!isValidElement(child)) continue;
    yield child;
    yield* elements(child.props.children);
  }
}

describe.each(LANGUAGES)("PlazaStage (%s)", (language) => {
  it.each([
    { count: 1, llmReady: false, destination: "characters" },
    { count: 1, llmReady: true, destination: "characters" },
    { count: 2, llmReady: false, destination: "settings" },
  ] as const)("guides users to $destination with $count characters and model ready: $llmReady", ({
    count, llmReady, destination,
  }) => {
    const actors = Array.from({ length: count }, (_, index): PlazaActor => ({
      key: String(index),
      name: `Character ${index}`,
      summary: "",
      personaPrompt: "",
      origin: "mine",
      avatar: null,
    }));
    vi.mocked(useState)
      .mockReturnValueOnce([actors, vi.fn()])
      .mockReturnValueOnce([false, vi.fn()]);
    vi.mocked(loadAppSettings).mockReturnValue({ theme: "light", language });
    vi.mocked(hasConfiguredLlmProfile).mockReturnValue(llmReady);

    const messages = aiMessages(language);
    const guidance = destination === "characters" ? messages.plazaNeedsCharacters : messages.plazaNeedsModel;
    const rendered = [...elements(PlazaStage({ characterCount: count, hiddenAuthorIds: new Set() }))];
    expect(rendered.some((node) => node.props.children === guidance)).toBe(true);
    const otherGuidance = destination === "characters" ? messages.plazaNeedsModel : messages.plazaNeedsCharacters;
    expect(rendered.some((node) => node.props.children === otherGuidance)).toBe(false);
    expect(rendered.filter((node) => node.props.class === "cat-plaza-slot")).toHaveLength(count);
    const button = rendered.find((node) => node.type === "button" &&
      toChildArray(node.props.children).includes(messages[destination]));
    expect(button).toBeDefined();

    const navigate = vi.fn();
    const unsubscribe = subscribeNavigationRequests(navigate);
    try {
      button!.props.onClick();
      expect(navigate).toHaveBeenCalledWith(destination);
    } finally {
      unsubscribe();
    }
  });
});

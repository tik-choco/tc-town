import { isValidElement, toChildArray, type ComponentChildren, type VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import { useAppSettings } from "../hooks/useAppSettings";
import firstRunMessages from "../i18n/firstRun.json";
import { LANGUAGES } from "../lib/appSettings";
import { CharactersView } from "./CharactersView";
import { WorldsView } from "./WorldsView";

vi.mock("preact/hooks", () => ({
  useEffect: () => {},
  useMemo: (compute: () => unknown) => compute(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial],
}));
vi.mock("../hooks/useAppSettings", () => ({ useAppSettings: vi.fn() }));
vi.mock("../lib/characterStorage", () => ({ listCharacters: () => [] }));
vi.mock("../lib/worlds", () => ({ listWorlds: () => [], worldsLoadFailed: () => false }));
vi.mock("../lib/network", () => ({ rooms: {} }));
vi.mock("../lib/catalog", () => ({}));
vi.mock("../lib/conversation", () => ({ listSessions: () => [] }));
vi.mock("./ChatView", () => ({ setPendingChatCharacterId: vi.fn() }));
vi.mock("@tik-choco/mistai/preact", () => ({ useLlmConfig: () => ({ config: {} }) }));
vi.mock("@tik-choco/mistai/llm-config", { spy: true });

type ElementProps = {
  children?: ComponentChildren;
  disabled?: boolean;
  tabIndex?: number;
  type?: string;
  onClick?: () => void;
};

function* elements(children: ComponentChildren): Generator<VNode<ElementProps>> {
  for (const child of toChildArray(children)) {
    if (!isValidElement(child)) continue;
    yield child as VNode<ElementProps>;
    yield* elements(child.props.children);
  }
}

describe.each(LANGUAGES)("first-run guidance (%s)", (language) => {
  const messages = firstRunMessages[language];

  it.each([
    { view: CharactersView, guidance: messages.characters, action: messages.createCharacter },
    { view: WorldsView, guidance: messages.worlds, action: messages.createWorld },
  ])("guides the user to $action", ({ view, guidance, action }) => {
    vi.mocked(useAppSettings).mockReturnValue({
      language,
      theme: "light",
      resolvedTheme: "light",
      setLanguage: vi.fn(),
      setTheme: vi.fn(),
    });

    const rendered = [...elements(view())];
    expect(rendered.some((node) => node.type === "p" && node.props.children === guidance)).toBe(true);

    const button = rendered.find((node) => node.type === "button" && node.props.children === action);
    expect(button).toBeDefined();
    // A native, enabled button participates in tab order and activates via Enter or Space.
    expect(button!.props.disabled).toBeFalsy();
    expect(button!.props.tabIndex).toBeUndefined();

    const input = rendered.find((node) => node.type === "input" && node.props.type === "text");
    expect(input!.props.disabled).toBeFalsy();
    const focus = vi.fn();
    Object.assign(input!.ref!, { current: { focus } });
    button!.props.onClick!();
    expect(focus).toHaveBeenCalledOnce();
  });
});

// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, expect, it, vi } from "vitest";
import { AppSettingsProvider } from "../hooks/useAppSettings";
import { saveAppSettings } from "../lib/appSettings";
import { getNode } from "../lib/mistClient";
import { CatalogView } from "./CatalogView";

const { init } = vi.hoisted(() => ({ init: vi.fn<() => Promise<void>>() }));
vi.mock("@tik-choco/mistlib-web", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistlib-web")>(),
  MistNode: class {
    initialized = false;
    init = async () => { await init(); this.initialized = true; };
    setConfig = vi.fn();
    onEvent = vi.fn();
    isRoomJoined = () => false;
    leaveAllRooms = vi.fn();
    joinRoomAsync = vi.fn().mockResolvedValue(undefined);
    leaveRoom = vi.fn();
    sendMessage = vi.fn();
  },
}));
vi.mock("../crypto/didIdentity", () => ({ ensureDidIdentity: async () => ({ did: "local" }) }));
vi.mock("./ChatView", () => ({ setPendingChatCharacterId: vi.fn() }));
vi.mock("./PlazaStage", () => ({ PlazaStage: () => null }));

afterEach(cleanup);

it("reconnects Plaza after a shared startup attempt fails", async () => {
  const startupError = new Error("Temporary startup failure");
  init.mockRejectedValueOnce(startupError).mockResolvedValueOnce(undefined);
  saveAppSettings({ theme: "light", language: "en" });

  render(<AppSettingsProvider><CatalogView /></AppSettingsProvider>);
  await expect(getNode()).rejects.toBe(startupError);
  const reconnect = await screen.findByRole("button", { name: "Reconnect" });
  expect(init).toHaveBeenCalledTimes(1);

  fireEvent.click(reconnect);
  expect((await screen.findByText("Connected")).getAttribute("role")).toBe("status");
  expect(init).toHaveBeenCalledTimes(2);
});

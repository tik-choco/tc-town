// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { getVrmBytesForAvatar } from "./library";
import { loadVrmForAvatar } from "./loader";
import {
  createTransientVrmAvatar,
  getTransientVrmBytes,
  isTransientVrmKey,
} from "./transientCache";

vi.mock("./library", async (importOriginal) => ({
  ...await importOriginal<typeof import("./library")>(),
  getVrmBytesForAvatar: vi.fn(),
}));

describe("transient VRM cache", () => {
  it("keeps bytes with the avatar in memory", async () => {
    const bytes = new Uint8Array([1]);
    const avatar = await createTransientVrmAvatar(bytes, "a.vrm");
    expect(getTransientVrmBytes(avatar)).toBe(bytes);
    expect(isTransientVrmKey(avatar.blobKey)).toBe(true);
    expect(isTransientVrmKey("file-1")).toBe(false);
  });

  it("does not fall back to the shared library for a transient avatar", async () => {
    const avatar = await createTransientVrmAvatar(new Uint8Array([1]), "a.vrm");
    await expect(loadVrmForAvatar({ ...avatar })).rejects.toThrow("VRM model not found");
    expect(getVrmBytesForAvatar).not.toHaveBeenCalled();
  });
});

import type { VrmAvatar } from "../types";
import { checksumOf } from "./library";

const TRANSIENT_VRM_KEY_PREFIX = "transient:";
// Keep the bytes for as long as the stage or renderer holds the avatar.
const bytesByAvatar = new WeakMap<VrmAvatar, Uint8Array>();

/** Creates an avatar backed only by in-memory bytes for the Plaza renderer. */
export async function createTransientVrmAvatar(bytes: Uint8Array, fileName: string): Promise<VrmAvatar> {
  const checksum = await checksumOf(bytes);
  const avatar: VrmAvatar = {
    kind: "vrm",
    blobKey: `${TRANSIENT_VRM_KEY_PREFIX}${checksum}`,
    checksum,
    fileName,
  };
  bytesByAvatar.set(avatar, bytes);
  return avatar;
}

export function isTransientVrmKey(blobKey: string): boolean {
  return blobKey.startsWith(TRANSIENT_VRM_KEY_PREFIX);
}

export function getTransientVrmBytes(avatar: VrmAvatar): Uint8Array | undefined {
  return bytesByAvatar.get(avatar);
}

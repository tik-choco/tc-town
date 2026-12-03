import { signStringWithDidIdentity, stableStringify } from "@tik-choco/mistai/identity";
import { ensureDidIdentity } from "../crypto/didIdentity";

export { verifyWire } from "@tik-choco/mistai/identity";

function signingPayload(wire: Record<string, unknown>): string {
  const unsigned = { ...wire };
  delete unsigned.signature;
  return stableStringify(unsigned);
}

/** Signs every field of `fields` (except `signature`) with the local DID identity. */
export async function signWireFields(
  fields: Record<string, unknown> & { fromId: string },
): Promise<string> {
  const identity = await ensureDidIdentity();
  if (identity.did !== fields.fromId) {
    throw new Error("wire fromId does not match the local DID identity");
  }
  return signStringWithDidIdentity(identity, signingPayload(fields));
}

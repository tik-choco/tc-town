import { normalizeVrmMeta } from "@tik-choco/mistseed/avatar/library";

export type VrmRedistributionReason =
  /** The author explicitly forbids redistribution. */
  | "prohibited"
  /** Licence metadata exists but doesn't say whether redistribution is OK (e.g. VRM 0.x "Other"). */
  | "undetermined"
  /** The file carries no VRM licence metadata at all. */
  | "no-meta"
  /** The bytes aren't a readable GLB/VRM file. */
  | "invalid";

export type VrmRedistribution =
  | { allowed: true; spec: "0.x" | "1.0" }
  | { allowed: false; reason: VrmRedistributionReason };

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_JSON_CHUNK = 0x4e4f534a; // "JSON"

/** VRM 0.x `licenseName` values that permit passing the unmodified model on. "Other" and "Redistribution_Prohibited" are deliberately absent. */
const VRM0_REDISTRIBUTABLE_LICENSES: ReadonlySet<string> = new Set([
  "CC0",
  "CC_BY",
  "CC_BY_NC",
  "CC_BY_SA",
  "CC_BY_NC_SA",
  "CC_BY_ND",
  "CC_BY_NC_ND",
]);

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads the JSON chunk of a GLB container, or null if the bytes aren't a well-formed GLB. */
export function readGlbJson(bytes: Uint8Array): Json | null {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) return null;
  if (view.getUint32(8, true) !== bytes.byteLength) return null;
  const chunkLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== GLB_JSON_CHUNK) return null;
  const jsonEnd = 20 + chunkLength;
  if (chunkLength % 4 !== 0 || jsonEnd > bytes.byteLength) return null;
  for (let offset = jsonEnd; offset < bytes.byteLength;) {
    if (offset + 8 > bytes.byteLength) return null;
    const length = view.getUint32(offset, true);
    if (view.getUint32(offset + 4, true) === GLB_JSON_CHUNK) return null;
    if (length % 4 !== 0 || offset + 8 + length > bytes.byteLength) return null;
    offset += 8 + length;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, jsonEnd));
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type MetaVerdict = "allowed" | "prohibited" | "undetermined";

function judgeMeta(extension: "VRM" | "VRMC_vrm", value: unknown): MetaVerdict {
  if (!isRecord(value) || !isRecord(value.meta)) return "undetermined";
  const meta = normalizeVrmMeta({ extensions: { [extension]: value } });
  if (!meta) return "undetermined";
  if (meta.vrmVersion === "1.0") {
    if (meta.allowRedistribution === true) return "allowed";
    if (meta.allowRedistribution === false) return "prohibited";
    return "undetermined";
  }
  const license = meta.licenseName;
  // The normalizer cleans strings for display. Require the exact license enum.
  if (!license || license !== value.meta.licenseName) return "undetermined";
  if (license === "Redistribution_Prohibited") return "prohibited";
  return VRM0_REDISTRIBUTABLE_LICENSES.has(license) ? "allowed" : "undetermined";
}

/**
 * Normalises the redistribution permission of an already-parsed glTF JSON
 * document. When a file carries both VRM 0.x and VRM 1.0 metadata, every one
 * of them must grant permission.
 */
export function evaluateGltfRedistribution(gltf: Json): VrmRedistribution {
  const extensions = isRecord(gltf.extensions) ? gltf.extensions : {};
  const vrm0 = extensions.VRM;
  const vrm1 = extensions.VRMC_vrm;

  if (!(isRecord(vrm0) && isRecord(vrm0.meta)) && !(isRecord(vrm1) && isRecord(vrm1.meta))) {
    return { allowed: false, reason: "no-meta" };
  }

  const verdicts: MetaVerdict[] = [];
  if (vrm1 !== undefined) verdicts.push(judgeMeta("VRMC_vrm", vrm1));
  if (vrm0 !== undefined) verdicts.push(judgeMeta("VRM", vrm0));

  if (verdicts.includes("prohibited")) return { allowed: false, reason: "prohibited" };
  if (verdicts.includes("undetermined")) return { allowed: false, reason: "undetermined" };
  return { allowed: true, spec: vrm1 === undefined ? "0.x" : "1.0" };
}

/** Judges raw `.vrm` bytes. Never throws. */
export function evaluateVrmRedistribution(bytes: Uint8Array | null | undefined): VrmRedistribution {
  if (!bytes) return { allowed: false, reason: "invalid" };
  const gltf = readGlbJson(bytes);
  if (!gltf) return { allowed: false, reason: "invalid" };
  return evaluateGltfRedistribution(gltf);
}

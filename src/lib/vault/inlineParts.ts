import { getBlob, putBlob } from '../idbBlobStore';
import { fingerprint } from './changeTracker';

export const PENDING_TEXT_KEY = 'tc-town:vault-pending-text-v1';
const TOKEN = /tc-town-attachment:(f:[0-9a-f]{64}):(\d+):end/g;
const DATA_URL = /data:[^\s"'<>()[\]`]+/g;
type Pending = Record<string, { encoded: unknown; visible: unknown }>;

export function pendingText(): Pending {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_TEXT_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry && typeof entry === 'object' && Object.hasOwn(entry, 'encoded') && Object.hasOwn(entry, 'visible'))) as Pending;
  } catch { return {}; }
}

async function walk(value: unknown, transform: (text: string) => Promise<string>): Promise<unknown> {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return Promise.all(value.map((item) => walk(item, transform)));
  if (value && typeof value === 'object') return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await walk(item, transform)])));
  return value;
}

/** Retain unavailable attachments in unchanged fields while allowing ordinary edits. */
export function overlayPending(current: unknown, old: unknown, encoded: unknown): unknown {
  if (typeof current === 'string') {
    const unchanged = typeof old === 'string' ? current === old
      : old && typeof old === 'object' && (old as { stringHash?: string }).stringHash === fingerprint(current);
    return unchanged && typeof encoded === 'string' ? encoded : current;
  }
  if (!current || typeof current !== 'object' || !old || typeof old !== 'object' || !encoded || typeof encoded !== 'object') return current;
  if (Array.isArray(current) && Array.isArray(old) && Array.isArray(encoded)) return current.map((value, index) => {
    const previous = value && typeof value === 'object' && typeof value.id === 'string'
      ? old.findIndex((entry) => entry && typeof entry === 'object' && entry.id === value.id) : index;
    return overlayPending(value, old[previous], encoded[previous]);
  });
  const entries = Object.entries(current).map(([key, value]) => [key, overlayPending(value, (old as Record<string, unknown>)[key], (encoded as Record<string, unknown>)[key])]);
  return Array.isArray(current) ? entries.map(([, value]) => value) : Object.fromEntries(entries);
}

/** Keep only hashes of displayed strings; decoded attachments stay out of localStorage. */
export function summarizeVisible(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return key === 'id' ? value : { stringHash: fingerprint(value) };
  if (Array.isArray(value)) return value.map((entry) => summarizeVisible(entry));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, summarizeVisible(entry, name)]));
  return value;
}

export async function encodeInline(value: unknown, digest: (bytes: Uint8Array) => Promise<string>, sizes: Record<string, number>): Promise<unknown> {
  return walk(value, async (text) => {
    let result = '', offset = 0;
    for (const match of text.matchAll(DATA_URL)) {
      if (match[0].length < 16 * 1024) continue;
      const bytes = new TextEncoder().encode(match[0]);
      const part = await digest(bytes);
      if (bytes.byteLength <= 32 * 1024 * 1024 - 64 * 1024) {
        const cached = await getBlob(part);
        if (!cached || await digest(new Uint8Array(await cached.arrayBuffer())) !== part) await putBlob(part, new Blob([bytes.buffer]));
      }
      sizes[part] = bytes.byteLength;
      result += text.slice(offset, match.index) + `tc-town-attachment:${part}:${bytes.byteLength}:end`;
      offset = match.index + match[0].length;
    }
    return result + text.slice(offset);
  });
}

export function inlineReferences(value: unknown): Array<{ id: string; size: number }> {
  const found: Array<{ id: string; size: number }> = [];
  const visit = (item: unknown) => {
    if (typeof item === 'string') for (const match of item.matchAll(TOKEN)) found.push({ id: match[1], size: Number(match[2]) });
    else if (item && typeof item === 'object') for (const child of Object.values(item)) visit(child);
  };
  visit(value);
  return found;
}

export async function decodeInline(value: unknown, read: (part: string) => Promise<Uint8Array | null>, onMissing: () => void): Promise<unknown> {
  return walk(value, async (text) => {
    let result = '', offset = 0;
    for (const match of text.matchAll(TOKEN)) {
      const bytes = await read(match[1]);
      if (!bytes) onMissing();
      if (bytes && bytes.byteLength !== Number(match[2])) throw new Error('Inconsistent attachment size');
      const url = bytes ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : '';
      if (url && (!url.startsWith('data:') || !url.match(/^data:[^\s"'<>()[\]`]+$/))) throw new Error('Invalid inline attachment');
      result += text.slice(offset, match.index) + url;
      offset = match.index + match[0].length;
    }
    return result + text.slice(offset);
  });
}

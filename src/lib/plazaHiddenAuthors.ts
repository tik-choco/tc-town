// Device-local preference. Author IDs match the signed catalog entries.
const HIDDEN_AUTHORS_KEY = "tc-town:plaza-hidden-authors-v1";

export interface HiddenAuthor {
  fromId: string;
  fromName: string;
}

const listeners = new Set<() => void>();

function coerceHiddenAuthor(value: unknown): HiddenAuthor | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.fromId !== "string" || v.fromId === "") return null;
  return {
    fromId: v.fromId,
    fromName: typeof v.fromName === "string" ? v.fromName : "",
  };
}

export function listHiddenAuthors(): HiddenAuthor[] {
  try {
    const raw = localStorage.getItem(HIDDEN_AUTHORS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: HiddenAuthor[] = [];
    for (const item of parsed) {
      const author = coerceHiddenAuthor(item);
      if (!author || seen.has(author.fromId)) continue;
      seen.add(author.fromId);
      out.push(author);
    }
    return out;
  } catch {
    return [];
  }
}

function write(authors: HiddenAuthor[]): void {
  try {
    localStorage.setItem(HIDDEN_AUTHORS_KEY, JSON.stringify(authors));
  } catch (error) {
    console.warn("plazaHiddenAuthors: failed to persist hidden authors", error);
  }
  for (const listener of listeners) listener();
}

export function isAuthorHidden(fromId: string): boolean {
  return listHiddenAuthors().some((author) => author.fromId === fromId);
}

export function hideAuthor(fromId: string, fromName = ""): void {
  if (!fromId) return;
  const all = listHiddenAuthors();
  if (all.some((author) => author.fromId === fromId)) return;
  write([{ fromId, fromName }, ...all]);
}

export function unhideAuthor(fromId: string): void {
  const all = listHiddenAuthors();
  const remaining = all.filter((author) => author.fromId !== fromId);
  if (remaining.length === all.length) return;
  write(remaining);
}

export function subscribeHiddenAuthors(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === HIDDEN_AUTHORS_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function withoutHiddenAuthors<T extends { fromId: string }>(entries: readonly T[]): T[] {
  const hidden = new Set(listHiddenAuthors().map((author) => author.fromId));
  return entries.filter((entry) => !hidden.has(entry.fromId));
}

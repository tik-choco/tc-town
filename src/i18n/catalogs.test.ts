import { describe, expect, it } from "vitest";
import { LANGUAGES } from "../lib/appSettings";

// Every locale catalog under this folder (including subfolders) must provide
// the same keys, with a non-empty value, in every supported language. New
// catalogs are picked up automatically.
const catalogs = import.meta.glob<unknown>("./**/*.json", { eager: true, import: "default" });

const placeholders = (text: string) => [...text.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Returns a human-readable list of problems; an empty list means the catalog is complete. */
function catalogProblems(catalog: unknown, languages: readonly string[] = LANGUAGES): string[] {
  if (!isRecord(catalog)) return ["catalog is not an object keyed by language"];
  const problems: string[] = [];
  const present = Object.keys(catalog).sort();
  const expected = [...languages].sort();
  if (present.join(",") !== expected.join(",")) problems.push(`languages are [${present}] instead of [${expected}]`);

  const keys = new Set<string>();
  for (const language of languages) {
    const messages = catalog[language];
    if (!isRecord(messages)) {
      problems.push(`${language} is not an object of messages`);
      continue;
    }
    for (const key of Object.keys(messages)) keys.add(key);
  }
  if (keys.size === 0) problems.push("catalog has no messages");

  const reference: Record<string, unknown> = isRecord(catalog.en) ? catalog.en : {};
  for (const language of languages) {
    const messages = isRecord(catalog[language]) ? (catalog[language] as Record<string, unknown>) : {};
    for (const key of keys) {
      const value = messages[key];
      if (typeof value !== "string" || value.trim() === "") {
        problems.push(`${language}.${key} is missing or empty`);
        continue;
      }
      const ref = reference[key];
      if (typeof ref === "string" && placeholders(value).join(",") !== placeholders(ref).join(",")) {
        problems.push(`${language}.${key} placeholders differ from en`);
      }
    }
  }
  return problems;
}

describe("locale catalogs", () => {
  it("finds at least one catalog", () => {
    expect(Object.keys(catalogs).length).toBeGreaterThan(0);
  });

  for (const [file, catalog] of Object.entries(catalogs)) {
    it(`${file} has every key in every supported language`, () => {
      expect(catalogProblems(catalog)).toEqual([]);
    });
  }
});

describe("catalogProblems", () => {
  const complete = () => Object.fromEntries(LANGUAGES.map((l) => [l, { hello: `hi {name} (${l})` }]));

  it("accepts a complete catalog", () => {
    expect(catalogProblems(complete())).toEqual([]);
  });

  it("reports a deleted zh value", () => {
    const catalog = complete();
    delete (catalog["zh-CN"] as Record<string, string>).hello;
    expect(catalogProblems(catalog)).toEqual(["zh-CN.hello is missing or empty"]);
  });

  it("reports blank values, missing languages, mismatched placeholders and empty catalogs", () => {
    const catalog = complete();
    (catalog.ja as Record<string, string>).hello = "   ";
    (catalog.en as Record<string, string>).bye = "bye";
    (catalog["zh-TW"] as Record<string, string>).hello = "hi {who}";
    delete catalog["zh-CN"];
    const problems = catalogProblems(catalog);
    expect(problems).toContain("ja.hello is missing or empty");
    expect(problems).toContain("ja.bye is missing or empty");
    expect(problems).toContain("zh-CN is not an object of messages");
    expect(problems).toContain("zh-TW.hello placeholders differ from en");
    expect(problems.some((p) => p.startsWith("languages are"))).toBe(true);
    expect(catalogProblems(Object.fromEntries(LANGUAGES.map((l) => [l, {}])))).toEqual(["catalog has no messages"]);
  });
});

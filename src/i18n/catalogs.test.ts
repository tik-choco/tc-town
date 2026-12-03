import { describe, expect, it } from "vitest";
import { LANGUAGES } from "../lib/appSettings";

// Every locale catalog in this folder must provide the same keys, with a
// non-empty value, in every supported language. New catalogs are picked up
// automatically.
type Catalog = Record<string, Record<string, unknown>>;
const catalogs = import.meta.glob<Catalog>("./*.json", { eager: true, import: "default" });

const placeholders = (text: string) => [...text.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();

describe("locale catalogs", () => {
  it("finds at least one catalog", () => {
    expect(Object.keys(catalogs).length).toBeGreaterThan(0);
  });

  for (const [file, catalog] of Object.entries(catalogs)) {
    describe(file, () => {
      it("only contains supported languages", () => {
        expect(Object.keys(catalog).sort()).toEqual([...LANGUAGES].sort());
      });

      const keys = new Set<string>();
      for (const language of LANGUAGES) for (const key of Object.keys(catalog[language] ?? {})) keys.add(key);

      for (const language of LANGUAGES) {
        it(`has a non-empty ${language} value for every key`, () => {
          const messages = catalog[language] ?? {};
          const reference = catalog.en ?? {};
          for (const key of keys) {
            const value = messages[key];
            expect(typeof value, `${language}.${key}`).toBe("string");
            expect((value as string).trim(), `${language}.${key}`).not.toBe("");
            if (typeof reference[key] === "string") {
              expect(placeholders(value as string), `${language}.${key} placeholders`).toEqual(placeholders(reference[key] as string));
            }
          }
        });
      }
    });
  }
});

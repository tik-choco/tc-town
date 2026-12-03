// Checks every locale catalog in src/i18n and its subfolders (not only the AI strings).
// The same check runs as part of `npm test` via src/i18n/catalogs.test.ts.
import fs from 'node:fs';
import assert from 'node:assert/strict';
const dir = new URL('../src/i18n/', import.meta.url);
const locales = ['en', 'ja', 'zh-CN', 'zh-TW'];
const placeholders = text => [...text.matchAll(/\{([^}]+)\}/g)].map(m => m[1]).sort();
const files = fs.readdirSync(dir, { recursive: true }).map(String).filter(f => f.endsWith('.json')).sort();
for (const file of files) {
  const catalogs = JSON.parse(fs.readFileSync(new URL(file, dir), 'utf8'));
  assert.deepEqual(Object.keys(catalogs).sort(), [...locales].sort(), file + ' locales');
  const keys = [...new Set(locales.flatMap(locale => Object.keys(catalogs[locale])))].sort();
  for (const locale of locales) {
    assert.deepEqual(Object.keys(catalogs[locale]).sort(), keys, file + ' ' + locale + ' keys');
    for (const key of keys) { assert.ok(catalogs[locale][key].trim(), file + ' ' + locale + ' ' + key); assert.deepEqual(placeholders(catalogs[locale][key]), placeholders(catalogs.en[key]), file + ' ' + locale + ' ' + key); }
  }
}
console.log('Locale catalogs (' + files.join(', ') + '): en, ja, zh-CN, zh-TW complete');

// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { AppSettingsProvider } from '../hooks/useAppSettings';
import { saveAppSettings } from '../lib/appSettings';
import { createCharacter, saveCharacter } from '../lib/characterStorage';
import { importVrmFile } from '../vrm/library';
import { SettingsView } from './SettingsView';

vi.mock('../lib/vault', () => ({ vault: {} }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function renderSettings() {
  saveAppSettings({ theme: 'light', language: 'en' });
  localStorage.setItem('tc-town:settings-tab', 'appearance');
  render(<AppSettingsProvider><SettingsView /></AppSettingsProvider>);
}

it('requests persistence once across character saves and VRM imports and shows the browser status', async () => {
  const persist = vi.fn().mockResolvedValue(true);
  const persisted = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('navigator', { storage: { persist, persisted } });

  const character = createCharacter('Aoi');
  expect(persist).toHaveBeenCalledOnce();
  saveCharacter(character);
  await importVrmFile(new File(['model bytes'], 'avatar.vrm'));

  renderSettings();
  expect(await screen.findByText('Browser storage is persistent.')).toBeTruthy();
  expect(persisted).toHaveBeenCalledOnce();
  expect(persist).toHaveBeenCalledOnce();
});

it.each([false, undefined])('suggests exporting a backup when persistence is %s', async (status) => {
  const storage = status === undefined ? undefined : { persisted: vi.fn().mockResolvedValue(status) };
  vi.stubGlobal('navigator', { storage });
  renderSettings();
  expect(await screen.findByText('Browser storage is not persistent. Export a backup to protect your local data.')).toBeTruthy();
});

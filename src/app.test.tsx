// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './app'
import { AppSettingsProvider } from './hooks/useAppSettings'
import { saveAppSettings } from './lib/appSettings'
import { markOnboardingDone } from './lib/onboarding'
import catalogMessages from './i18n/catalog.json'
import firstRunMessages from './i18n/firstRun.json'
import navigationMessages from './i18n/navigation.json'

vi.mock(import('@tik-choco/mistai/preact'), async importOriginal => ({
  ...await importOriginal(),
  useRoomProviders: () => ({}),
}))
vi.mock('./views/CatalogView', () => ({ CatalogView: () => null }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it.each([
  ['en', ['Characters', 'Worlds', 'Plaza', 'Conversation', 'Voice Calls', 'Settings']],
  ['zh-CN', ['角色', '世界观', '广场', '对话', '通话', '设置']],
] as const)('names all navigation buttons and marks the current view in %s', (language, names) => {
  saveAppSettings({ language, theme: 'light' })
  markOnboardingDone()
  render(<AppSettingsProvider><App /></AppSettingsProvider>)

  const navigation = within(screen.getByRole('navigation'))
  const buttons = names.map(name => {
    const button = navigation.getByRole('button', { name })
    expect(button.getAttribute('aria-label')).toBe(name)
    expect(button.getAttribute('title')).toBe(name)
    return button
  })
  expect(navigation.getAllByRole('button', { current: 'page' })).toEqual([buttons[2]])

  fireEvent.click(buttons[1])
  expect(navigation.getAllByRole('button', { current: 'page' })).toEqual([buttons[1]])
})

function openFirstCharacterForm(language: 'ja' | 'en' | 'zh-CN') {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network blocked')))
  saveAppSettings({ language, theme: 'light' })
  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  const guide = within(screen.getByRole('dialog'))
  fireEvent.click(guide.getByRole('button', { name: catalogMessages[language].createCharacter }))
  const name = screen.getByPlaceholderText<HTMLInputElement>('新しいキャラクター名')
  fireEvent.input(name, { target: { value: 'Minato' } })
  return name
}

it.each(['ja', 'en', 'zh-CN'] as const)('confirms the first save and returns to Characters in %s', language => {
  openFirstCharacterForm(language)
  fireEvent.click(screen.getByRole('button', { name: firstRunMessages[language].create, exact: true }))

  const characters = navigationMessages[language].characters
  const confirmation = screen.getByRole('status').textContent
  expect(confirmation).toBe(firstRunMessages[language].characterSaved)
  expect(confirmation).toContain(characters)

  cleanup()
  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(within(screen.getByRole('navigation')).getByRole('button', { current: 'page', name: characters })).toBeTruthy()
  expect(screen.getByRole('button', { name: /Minato/ })).toBeTruthy()
  expect(screen.queryByText(firstRunMessages[language].characterSaved)).toBeNull()
})

it('keeps the name and omits confirmation when character storage fails', () => {
  const input = openFirstCharacterForm('en')
  const storage = localStorage
  vi.stubGlobal('localStorage', {
    getItem: storage.getItem.bind(storage),
    removeItem: storage.removeItem.bind(storage),
    setItem(key: string, value: string) {
      if (key === 'tc-town:characters') throw new DOMException('Storage full', 'QuotaExceededError')
      storage.setItem(key, value)
    },
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})

  fireEvent.click(screen.getByRole('button', { name: 'Create', exact: true }))

  expect(screen.getByRole('alert').textContent).toBe(firstRunMessages.en.characterSaveFailed)
  expect(screen.queryByText(firstRunMessages.en.characterSaved)).toBeNull()
  expect(input.value).toBe('Minato')
  expect(localStorage.getItem('tc-town:characters')).toBeNull()
})

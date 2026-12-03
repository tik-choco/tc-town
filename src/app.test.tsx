// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from './app'
import { AppSettingsProvider } from './hooks/useAppSettings'
import { saveAppSettings } from './lib/appSettings'
import { markOnboardingDone } from './lib/onboarding'

vi.mock(import('@tik-choco/mistai/preact'), async importOriginal => ({
  ...await importOriginal(),
  useRoomProviders: () => ({}),
}))
vi.mock('./views/CatalogView', () => ({ CatalogView: () => null }))

afterEach(() => {
  cleanup()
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

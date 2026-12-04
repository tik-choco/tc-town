// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyLlmConfig, saveLlmConfig } from '@tik-choco/mistai/llm-config'
import { App } from './app'
import { setPendingCatalogShareCid } from './views/CatalogView'
import { AppSettingsProvider } from './hooks/useAppSettings'
import { saveAppSettings } from './lib/appSettings'
import { markOnboardingDone } from './lib/onboarding'
import { createCharacter, listCharacters } from './lib/characterStorage'
import { storage_kv_get } from './lib/mistClient'
import * as vaultLink from './lib/vault/link'
import catalogMessages from './i18n/catalog.json'
import characterMessages from './i18n/characters.json'
import firstRunMessages from './i18n/firstRun.json'
import navigationMessages from './i18n/navigation.json'
import { aiMessages } from './i18n/ai'
import { createSession, listSessions } from './lib/conversation'

vi.mock(import('@tik-choco/mistai/preact'), async importOriginal => ({
  ...await importOriginal(),
  useRoomProviders: () => ({}),
}))
vi.mock(import('./lib/mistClient'), async importOriginal => ({
  ...await importOriginal(),
  getNode: vi.fn(),
  storage_kv_get: vi.fn(),
}))
vi.mock('./views/CatalogView', () => ({ CatalogView: () => null, setPendingCatalogShareCid: vi.fn() }))

afterEach(() => {
  cleanup()
  history.replaceState(null, "", location.pathname)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('opens the Plaza with an invalid share link even on the first visit', () => {
  saveAppSettings({ language: 'en', theme: 'light' })
  history.replaceState(null, '', '#catalog=')
  render(<AppSettingsProvider><App /></AppSettingsProvider>)

  expect(setPendingCatalogShareCid).toHaveBeenCalledWith(null)
  expect(screen.getByRole('button', { name: 'Plaza', current: 'page' })).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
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

it.each(['Worlds', 'Conversation'])('reopens %s after a remount', name => {
  saveAppSettings({ language: 'en', theme: 'light' })
  markOnboardingDone()
  createCharacter('Minato')
  const app = render(<AppSettingsProvider><App /></AppSettingsProvider>)
  fireEvent.click(screen.getByRole('button', { name }))
  app.unmount()

  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(screen.getByRole('button', { name, current: 'page' })).toBeTruthy()
})

it.each([
  [false, 'unknown', 'Plaza'],
  [false, 'worlds', 'Plaza'],
  [true, 'unknown', 'Characters'],
] as const)('uses the default for saved character %s and stored workspace %s', (hasCharacter, stored, name) => {
  saveAppSettings({ language: 'en', theme: 'light' })
  markOnboardingDone()
  if (hasCharacter) createCharacter('Minato')
  localStorage.setItem('tc-town:last-workspace', stored)

  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(screen.getByRole('button', { name, current: 'page' })).toBeTruthy()
})

it('prioritizes catalog and Vault links without replacing the last selection', () => {
  saveAppSettings({ language: 'en', theme: 'light' })
  markOnboardingDone()
  createCharacter('Minato')
  localStorage.setItem('tc-town:last-workspace', 'worlds')
  const pendingVault = vi.spyOn(vaultLink, 'hasPendingVaultLink').mockReturnValue(true)
  history.replaceState(null, '', '#catalog=')

  const share = render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(screen.getByRole('button', { name: 'Plaza', current: 'page' })).toBeTruthy()
  share.unmount()
  history.replaceState(null, '', location.pathname)

  const vault = render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(screen.getByRole('button', { name: 'Settings', current: 'page' })).toBeTruthy()
  vault.unmount()
  pendingVault.mockReturnValue(false)

  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(screen.getByRole('button', { name: 'Worlds', current: 'page' })).toBeTruthy()
})

function openFirstCharacterForm(language: 'ja' | 'en' | 'zh-CN') {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network blocked')))
  saveAppSettings({ language, theme: 'light' })
  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  const guide = within(screen.getByRole('dialog'))
  expect(guide.getByRole('button', { name: catalogMessages[language].sampleAction })).toBeTruthy()
  fireEvent.click(guide.getByRole('button', { name: catalogMessages[language].createCharacter }))
  const name = guide.getByRole<HTMLInputElement>('textbox', { name: firstRunMessages[language].characterName })
  expect(document.activeElement).toBe(name)
  return { guide, name }
}

it.each(['ja', 'en', 'zh-CN'] as const)('starts a conversation from the first-save confirmation in %s', async language => {
  const { guide, name } = openFirstCharacterForm(language)
  fireEvent.input(name, { target: { value: 'Minato' } })
  fireEvent.submit(guide.getByRole('button', { name: firstRunMessages[language].create, exact: true }).closest('form')!)
  const character = listCharacters()[0]
  const confirmation = screen.getByRole('status').parentElement!
  fireEvent.click(within(confirmation).getByRole('button', { name: characterMessages[language].talk }))

  const navigation = within(screen.getByRole('navigation'))
  const chat = navigation.getByRole('button', { name: navigationMessages[language].chat })
  const settings = navigation.getByRole('button', { name: navigationMessages[language].settings })
  const expectParticipant = () => waitFor(() => {
    expect(screen.getByRole('button', { name: 'Minato' })).toBeTruthy()
  })
  expect(chat.getAttribute('aria-current')).toBe('page')
  await expectParticipant()
  expect(screen.getByText(aiMessages(language).noModel)).toBeTruthy()
  const [session] = listSessions()
  expect(session.participantIds).toEqual([character.id])
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: aiMessages(language).settings }))
  expect(settings.getAttribute('aria-current')).toBe('page')
  const otherSession = createSession()
  expect(listSessions()[0].id).toBe(otherSession.id)
  saveLlmConfig({
    ...emptyLlmConfig(),
    providers: [{ id: 'mock', label: 'Mock', baseUrl: 'https://mock.invalid/v1', apiKey: '', models: ['chat'] }],
    defaultModel: { providerId: 'mock', model: 'chat' },
  })
  fireEvent.click(chat)
  await expectParticipant()
  expect(screen.queryByText(aiMessages(language).noModel)).toBeNull()
  expect(listSessions()).toHaveLength(2)
})

it.each(['ja', 'en', 'zh-CN'] as const)('validates and saves the first character inside the guide in %s', language => {
  const { guide, name } = openFirstCharacterForm(language)
  const submit = guide.getByRole('button', { name: firstRunMessages[language].create, exact: true })
  fireEvent.submit(submit.closest('form')!)
  expect(guide.getByRole('alert').textContent).toBe(firstRunMessages[language].characterNameRequired)
  expect(listCharacters()).toHaveLength(0)

  fireEvent.input(name, { target: { value: '  Minato  ' } })
  fireEvent.submit(submit.closest('form')!)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(listCharacters().map(character => character.sheet.name)).toEqual(['Minato'])
  expect(screen.getByRole('button', { name: /Minato/ }).classList.contains('is-active')).toBe(true)
  expect(screen.getByDisplayValue('Minato')).toBeTruthy()

  const characters = navigationMessages[language].characters
  const confirmation = screen.getByRole('status').textContent
  expect(confirmation).toBe(firstRunMessages[language].characterSaved)
  expect(confirmation).toContain(characters)

  cleanup()
  history.replaceState(null, "", location.pathname)
  render(<AppSettingsProvider><App /></AppSettingsProvider>)
  expect(within(screen.getByRole('navigation')).getByRole('button', { current: 'page', name: characters })).toBeTruthy()
  expect(screen.getByRole('button', { name: /Minato/ })).toBeTruthy()
  expect(screen.queryByText(firstRunMessages[language].characterSaved)).toBeNull()
})

it('keeps the name and omits confirmation when character storage fails', () => {
  const { guide, name: input } = openFirstCharacterForm('en')
  fireEvent.input(input, { target: { value: 'Minato' } })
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

  fireEvent.submit(guide.getByRole('button', { name: 'Create', exact: true }).closest('form')!)

  expect(screen.getByRole('alert').textContent).toBe(firstRunMessages.en.characterSaveFailed)
  expect(screen.queryByText(firstRunMessages.en.characterSaved)).toBeNull()
  expect(input.value).toBe('Minato')
  expect(localStorage.getItem('tc-town:characters')).toBeNull()
})

it.each(['ja', 'en', 'zh-CN'] as const)('continues the most recent conversation from Characters in %s', async language => {
  saveAppSettings({ language, theme: 'light' })
  markOnboardingDone()
  const older = createCharacter('Aoi')
  const recent = createCharacter('Minato')
  const message = (sessionId: string, text: string, timestamp: number) =>
    ({ id: `${sessionId}-1`, speakerId: 'user', text, timestamp })
  const transcripts = new Map([
    ['tc-town:conversation:s-old', [message('s-old', 'Hello Aoi', 2)]],
    ['tc-town:conversation:s-recent', [message('s-recent', 'See you tomorrow', 4)]],
  ])
  vi.mocked(storage_kv_get).mockImplementation(async key =>
    new TextEncoder().encode(JSON.stringify(transcripts.get(key) ?? [])),
  )
  localStorage.setItem('tc-town:conversations', JSON.stringify([
    { id: 's-old', title: 'Old chat', participantIds: [older.id], createdAt: 1, updatedAt: 2 },
    { id: 's-recent', title: 'Recent chat', participantIds: [recent.id], createdAt: 3, updatedAt: 4 },
    { id: 's-empty', title: 'Empty chat', participantIds: [older.id], createdAt: 1, updatedAt: 5 },
  ]))
  render(<AppSettingsProvider><App /></AppSettingsProvider>)

  const continueLabel = (name: string) => characterMessages[language].continueConversation.replace('{name}', name)
  const resume = await screen.findByRole('button', { name: new RegExp(continueLabel('Minato')) })
  expect(screen.queryByRole('button', { name: new RegExp(continueLabel('Aoi')) })).toBeNull()
  const listItem = screen.getAllByRole('button', { name: /Minato/ }).find(button => button !== resume)!
  expect(resume.compareDocumentPosition(listItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

  fireEvent.click(resume)
  const navigation = within(screen.getByRole('navigation'))
  expect(navigation.getByRole('button', { current: 'page' }).getAttribute('aria-label')).toBe(navigationMessages[language].chat)
  expect(await screen.findByText('See you tomorrow')).toBeTruthy()
  expect(screen.queryByText('Hello Aoi')).toBeNull()
})

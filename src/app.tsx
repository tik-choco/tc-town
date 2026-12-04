import { useEffect, useState } from 'preact/hooks'
import { Users, Globe, MessagesSquare, Phone, Settings, Trees } from 'lucide-preact'
import { CharactersView } from './views/CharactersView'
import { WorldsView } from './views/WorldsView'
import { ChatView } from './views/ChatView'
import { VoiceView } from './views/VoiceView'
import { SettingsView } from './views/SettingsView'
import { CatalogView, setPendingCatalogShareCid } from './views/CatalogView'
import { Onboarding } from './components/Onboarding'
import { markOnboardingDone, shouldShowOnboarding, subscribeOnboardingRequests } from './lib/onboarding'
import { subscribeNavigationRequests, type AppView } from './lib/navigation'
import { parseCatalogShareInput } from './lib/catalog'
import { hasPendingVaultLink } from './lib/vault/link'
import { useLlmConfig, useRoomProviders } from '@tik-choco/mistai/preact'
import { rooms } from './lib/network'
import { loadProviderSettings, subscribeProviderSettings } from './lib/llmSettings'
import { listCharacters, subscribeCharacters } from './lib/characterStorage'
import { useAppSettings } from './hooks/useAppSettings'
import navigationMessages from './i18n/navigation.json'
import './app.css'

const NAV: Array<{ id: AppView; icon: typeof Users }> = [
  { id: 'characters', icon: Users },
  { id: 'worlds', icon: Globe },
  { id: 'catalog', icon: Trees },
  { id: 'chat', icon: MessagesSquare },
  { id: 'voice', icon: Phone },
  { id: 'settings', icon: Settings },
]

function isCatalogShareLink() {
  return location.hash.startsWith("#catalog=")
}

// A `#catalog=<cid>` share link (see lib/catalog.ts's shareLinkForCid) should
// land the user straight in the catalog (ひろば) view with the import
// pre-filled and running, rather than requiring them to navigate there and
// paste it in manually. Resolved once, synchronously, before first render so
// there's no flash of the default view; the cid itself is handed to
// CatalogView via a tiny module-level setter (see setPendingCatalogShareCid)
// since prop-threading it through the view-switch in <main> isn't worth the
// churn for a one-shot deep link.
//
// Precedence: (1) a share-link deep link always wins, (2) a brand-new user
// with zero characters lands on ひろば so they see what's possible before
// building their own, (3) everyone else lands on their character list.
function resolveInitialView(): AppView {
  if (isCatalogShareLink()) {
    setPendingCatalogShareCid(parseCatalogShareInput(location.hash))
    return 'catalog'
  }
  if (hasPendingVaultLink()) return 'settings'
  if (listCharacters().length === 0) return 'catalog'
  return 'characters'
}

export function App() {
  const { language } = useAppSettings()
  const [{ view, focusCharacterName, savedCharacterId }, setNavigation] = useState<{
    view: AppView; focusCharacterName: boolean; savedCharacterId?: string
  }>(() => ({
    view: resolveInitialView(),
    focusCharacterName: false,
  }))
  const { config } = useLlmConfig()
  const [local, setLocal] = useState(loadProviderSettings)
  const [characters, setCharacters] = useState(listCharacters)
  useEffect(() => subscribeProviderSettings(() => setLocal(loadProviderSettings())), [])
  useEffect(() => subscribeCharacters(() => setCharacters(listCharacters())), [])
  useRoomProviders({ config, roomProvide: local.roomProvide, consumers: rooms,
    taskRefs: [...Object.values(local.tasks).map(task => task.ref), ...characters.map(c => c.llmRef)],
    settingsOpen: view === 'settings',
  })

  // Lets any view (e.g. a CTA button) ask the shell to switch views without
  // prop-threading a setView callback through every view.
  useEffect(() => subscribeNavigationRequests((view, options) => {
    setNavigation({ view, focusCharacterName: options?.focusCharacterName ?? false })
  }), [])

  // First-run wizard: shown once on a fresh install, and re-openable from the
  // settings screen. Closing it (any path) marks onboarding done.
  const [onboarding, setOnboarding] = useState<{ trigger?: HTMLElement } | null>(() =>
    !isCatalogShareLink() && shouldShowOnboarding() ? {} : null,
  )
  useEffect(() => subscribeOnboardingRequests((trigger) => setOnboarding({ trigger })), [])

  const [openSample, setOpenSample] = useState(false)

  function closeOnboarding() {
    markOnboardingDone()
    setOnboarding(null)
  }

  function openSavedCharacter(savedCharacterId: string) {
    closeOnboarding()
    setNavigation({ view: 'characters', focusCharacterName: false, savedCharacterId })
  }

  function trySampleConversation() {
    closeOnboarding()
    setNavigation({ view: 'catalog', focusCharacterName: false })
    setOpenSample(true)
  }

  return (
    <div class="tc-town-shell">
      <header class="tc-town-header">
        <h1>TC Town</h1>
        <span class="tc-town-current-view">{navigationMessages[language][view]}</span>
        <nav class="tc-town-nav">
          {NAV.map(({ id, icon: Icon }) => {
            const label = navigationMessages[language][id]
            return (
              <button
                key={id}
                aria-current={view === id ? 'page' : undefined}
                aria-label={label}
                title={label}
                onClick={() => setNavigation({ view: id, focusCharacterName: false })}
              >
                <Icon size={16} aria-hidden="true" />
                {/* Wrapped so shell.css can hide just the text at narrow widths
                    (icon-only nav) while aria-label/title above keep the label
                    available to assistive tech and mouse hover. */}
                <span class="tc-town-nav-label">{label}</span>
              </button>
            )
          })}
        </nav>
      </header>
      <main class="tc-town-main">
        {/* Mounted on demand — switching views tears the previous one down so
            in-flight calls/mic streams are released by each view's cleanup.
            key={view} forces this wrapper to remount on every switch so the
            enter animation (see .tc-town-view in shell.css) replays. */}
        <div key={view} class="tc-town-view">
          {view === 'characters' && <CharactersView focusName={focusCharacterName} savedCharacterId={savedCharacterId} />}
          {view === 'worlds' && <WorldsView />}
          {view === 'chat' && <ChatView />}
          {view === 'voice' && <VoiceView />}
          {view === 'catalog' && <CatalogView openSample={openSample} onSampleOpened={() => setOpenSample(false)} />}
          {view === 'settings' && <SettingsView />}
        </div>
      </main>
      {onboarding && <Onboarding onClose={closeOnboarding} onTrySample={trySampleConversation} onCharacterSaved={openSavedCharacter} trigger={onboarding.trigger} />}
    </div>
  )
}

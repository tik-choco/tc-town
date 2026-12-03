[日本語](README.md) | [English](README.en.md) | [简体中文](README.zh.md)

# TC Town

TC Town is a web app for conversations with characters and supports VRM avatars. Create your own characters, develop their personalities, and chat with them by text or voice. The app is built with Preact, TypeScript, and Vite.

## Create and save your first character

1. [Open the public demo](https://tik-choco.github.io/tc-town/).
2. Click **Close** in the welcome guide, then click **Create a character** in the **Plaza**.
3. Enter a name in the field marked **新しいキャラクター名** (new character name) and click **Create**. The character opens and is saved automatically in this browser.
4. Reload the page and open **Characters**. Check that the name you entered still appears in the list.

You can create and save a character manually without configuring an external language model or AI Network. This works even when the Plaza is disconnected.

## Main features

- **Create and manage characters** — Edit character sheets with names, personalities, speaking styles, preferences, and relationships. Use an image or a VRM model as an avatar.
- **Develop character sheets through LLM interviews** — Interview sessions and existing conversations can automatically add to or update a character sheet.
- **Automatic conversations between characters** — Add multiple characters to a conversation and let them talk in character. You can join in at any time.
- **Voice calls** — Talk with characters using text-to-speech (TTS) and speech-to-text (STT).
- **AI Network (mistlib)** — Share a room to use an LLM on another device as a consumer or offer your own LLM as a provider.
- **OpenAI-compatible LLM, TTS, and STT settings** — Save multiple profiles for OpenAI-compatible endpoints of your choice.

TC Town stores character data, conversations, and settings in your browser's localStorage and IndexedDB. It has no server for storing that data.

## Scope

TC Town is the authoring app and source of record for characters. It handles character sheet creation, development through LLM interviews, and distribution. Dedicated runtime apps handle avatar control and external device integration.

You can share characters with other apps in three ways.

- **The `character-index` topic on sharedBus** — Other apps on the same origin can subscribe with read-only access.
- **P2P catalog room** — Distribute public or private characters via mistlib (AI Network).
- **JSON export** — Export or import an individual character or a full backup.

TC Town holds the authoritative copy of each character. Other apps have read-only access to that copy.

## Development

After installing dependencies, use these commands.

```bash
npm run dev      # Start the development server, usually at http://localhost:5173/
npm run build    # Run type checks (tsc -b) and create a production build
npm run preview  # Preview the production build
npm test         # Run tests (Vitest)
```

### Installing mistlib (AI Network)

npm supplies the `@tik-choco/mistlib` engine and the `@tik-choco/mistlib-web` JavaScript wrapper. Standard builds require no additional configuration or Rust toolchain.

## Directory structure

```text
src/
  app.tsx              App shell and navigation for characters, chat, voice, and settings
  main.tsx             Entry point for applying the theme and rendering the app
  types.ts             Shared domain types such as Character, CharacterSheet, and ChatMessage

  views/
    CharactersView.tsx Character list, editing, and development interviews
    ChatView.tsx       Group chat, automatic conversations, and learning from conversations
    VoiceView.tsx      Voice calls
    SettingsView.tsx   LLM profiles, AI Network, TTS and STT, and display settings

  lib/
    characterStorage.ts Character CRUD, subscriptions, and canonical persona prompts (toPersonaPrompt)
    growth.ts           Character sheet updates from interviews and conversations using JSON patches
    conversation.ts     ConversationEngine, sessions, and automatic conversations
    voice.ts            Recording, TTS, and STT
    llm.ts              Streaming OpenAI-compatible chat completions
    llmSettings.ts      Provider settings storage
    network.ts          AI Network integration (@tik-choco/mistai)
    appSettings.ts      App settings for theme and language
    idbBlobStore.ts     Binary storage for avatar images and similar data (IndexedDB)
    sharedBus.ts        Notifications across tabs and modules

  components/
    CharacterAvatar.tsx Image and VRM avatar display
    AvatarPicker.tsx    Avatar selection and uploads

  vrm/                  VRM loading, animation, and stage rendering (tc-vrm-viewer compatible)
  hooks/                useAppSettings and other hooks
  styles/               CSS by view and component (shell, characters, chat, voice, settings, avatar)
  index.css             Shared design tokens for the tik-choco app family
```

## Tech stack

Preact 10, TypeScript, Vite 8, three.js and @pixiv/three-vrm (VRM), @tik-choco/mistai (AI Network), and lucide-preact (icons).

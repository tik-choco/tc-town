[日本語](README.md) | [English](README.en.md) | [简体中文](README.zh.md)

# TC Town

TC Town 是一款支持 VRM 的网页角色聊天应用。你可以创建自己的角色，逐步丰富其性格，并与他们进行文字聊天或语音通话。应用使用 Preact、TypeScript 和 Vite 构建。

## 创建并保存第一个角色

1. [打开公开演示](https://tik-choco.github.io/tc-town/)。
2. 点击新手引导中的 **关闭**，然后在 **广场** 点击 **创建角色**。
3. 在显示 **新しいキャラクター名**（新角色名称）的输入框中输入名字，再点击 **创建**。角色页面随即打开，角色会自动保存在当前浏览器中。
4. 刷新页面并打开 **角色**，确认列表中仍有刚才输入的名字。

手动创建和保存角色无需配置外部语言模型或 AI Network。广场未连接时也可以创建角色。

## 主要功能

- **创建和管理角色** — 编辑角色档案，包括姓名、性格、说话方式、喜好和人际关系。头像支持图片和 VRM 模型。
- **通过 LLM 访谈完善角色档案** — 根据访谈或已有对话自动补充和更新角色档案。
- **多角色自动对话** — 将多个角色加入同一个会话，让他们按照各自的设定自动对话。你也可以随时加入。
- **语音通话** — 使用文本转语音（TTS）和语音转文本（STT）与角色交谈。
- **AI Network（mistlib）** — 共享房间，以使用者身份调用其他设备上的 LLM，或以提供者身份共享自己的 LLM。
- **兼容 OpenAI 的 LLM、TTS 和 STT 设置** — 可为自选的 OpenAI 兼容接口保存多套配置。

TC Town 将角色、对话和设置保存在浏览器的 localStorage 和 IndexedDB 中。应用没有用于存储这些数据的服务器。

## 应用定位

TC Town 用于创作和管理角色原始档案，负责创建角色档案、通过 LLM 访谈完善档案，以及分发角色。驱动虚拟形象和连接外部设备等功能由专用的运行时应用负责。

你可以通过以下三种方式将角色分发给其他应用。

- **sharedBus 的 `character-index` 主题** — 同源的其他应用可以只读订阅。
- **P2P 目录房间** — 通过 mistlib（AI Network）分发公开或私有角色。
- **JSON 导出** — 可将单个角色或完整备份导出为文件，也可从文件导入。

角色原始档案始终由 TC Town 保存，其他应用只有读取权限。

## 开发

安装依赖后，可以使用以下命令。

```bash
npm run dev      # 启动开发服务器，通常位于 http://localhost:5173/
npm run build    # 执行类型检查（tsc -b）并生成生产构建
npm run preview  # 预览生产构建
npm test         # 运行测试（Vitest）
```

### 安装 mistlib（AI Network）

引擎 `@tik-choco/mistlib` 和 JavaScript 封装 `@tik-choco/mistlib-web` 均通过 npm 安装。常规构建无需额外配置或 Rust 工具链。

## 目录结构

```text
src/
  app.tsx              应用外壳及角色、对话、通话和设置导航
  main.tsx             应用入口，负责应用主题和渲染
  types.ts             共享的领域类型，例如 Character、CharacterSheet 和 ChatMessage

  views/
    CharactersView.tsx 角色列表、编辑和成长访谈
    ChatView.tsx       多角色聊天、自动对话和从对话中学习
    VoiceView.tsx      语音通话
    SettingsView.tsx   LLM 配置、AI Network、TTS 和 STT 以及显示设置

  lib/
    characterStorage.ts 角色的增删改查、订阅和标准角色提示词生成（toPersonaPrompt）
    growth.ts           从访谈和对话中提取信息，以 JSON 补丁更新角色档案
    conversation.ts     对话引擎（ConversationEngine）、会话和自动对话
    voice.ts            录音、TTS 和 STT
    llm.ts              流式 OpenAI 兼容聊天补全
    llmSettings.ts      保存提供方设置
    network.ts          AI Network 集成（@tik-choco/mistai）
    appSettings.ts      应用主题和语言设置
    idbBlobStore.ts     头像图片等二进制数据的存储（IndexedDB）
    sharedBus.ts        跨标签页和模块的通知

  components/
    CharacterAvatar.tsx 显示图片和 VRM 头像
    AvatarPicker.tsx    选择和上传头像

  vrm/                  VRM 加载、动画和舞台渲染（兼容 tc-vrm-viewer）
  hooks/                useAppSettings 等钩子
  styles/               各页面和组件的 CSS（shell、characters、chat、voice、settings、avatar）
  index.css             tik-choco 系列应用共用的设计变量
```

## 技术栈

Preact 10、TypeScript、Vite 8、three.js 和 @pixiv/three-vrm（VRM）、@tik-choco/mistai（AI Network），以及 lucide-preact（图标）。

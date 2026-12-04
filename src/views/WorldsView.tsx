import { useEffect, useRef, useState } from "preact/hooks";
import { Plus, Trash2, Globe, Users, FileText, Sparkles } from "lucide-preact";
import type { WorldSetting } from "../lib/worlds";
import { createWorld, deleteWorld, getWorld, listWorlds, saveWorld, subscribeWorlds, worldsLoadFailed } from "../lib/worlds";
import { listCharacters, subscribeCharacters } from "../lib/characterStorage";
import { requestChatCompletion } from "../lib/llm";
import { type Character, type ChatMessage } from "../types";
import { CharacterAvatar } from "../components/CharacterAvatar";
import { useAppSettings } from "../hooks/useAppSettings";
import firstRunMessages from "../i18n/firstRun.json";
import storageMessages from "../i18n/worldsStorage.json";
import "../styles/worlds.css";

function inputValue(event: Event): string {
  return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
}

const DESCRIPTION_TEMPLATE = `## 時代
（いつの時代か、時間の流れ方や技術水準など）

## 場所
（舞台となる土地、地理・気候・街並みなどの特徴）

## 社会・文化
（社会の仕組み、身分や組織、価値観、言語や風習）

## 雰囲気
（この世界全体に漂う空気感、色や音のイメージ）

## 独自のルール
（この世界特有の法則・制約・力・タブーなど）

## このごろの出来事
（直近で起きている事件や噂、話題になっていること）`;

/** ~200 chars of existing description is treated as "already substantial" for the AI-enrich prompt branch. */
const SUBSTANTIAL_DESCRIPTION_LENGTH = 200;

function buildEnrichMessages(draft: WorldSetting, members: Character[]): ChatMessage[] {
  const name = draft.name.trim() || "無題の世界";
  const description = draft.description.trim();
  const isSubstantial = description.length >= SUBSTANTIAL_DESCRIPTION_LENGTH;

  const modeInstruction = isSubstantial
    ? "既存の説明はすでにある程度書き込まれています。書かれている内容と矛盾しないように保ちながら、" +
      "手薄な側面（時代・場所・社会文化・雰囲気・独自のルール・このごろの出来事など）を補って拡張してください。" +
      "すでにある良い記述は活かし、丸ごと書き換えないでください。"
    : "現在の説明はまだ薄い状態です。世界観の骨格からしっかり構築し、豊かに書き起こしてください。";

  const system =
    "あなたは物語世界の設定を練り上げるクリエイティブライティングの専門家です。" +
    "与えられた世界観の名前・現在の説明文（と、参考になる場合は所属キャラクターの情報）をもとに、" +
    "「時代」「場所」「社会・文化」「雰囲気」「独自のルール」「このごろの出来事」といった側面を意識しながら、" +
    "より奥行きのある説明文を日本語で書いてください。\n\n" +
    "出力条件:\n" +
    "- 説明文の本文のみを出力すること（前置き・後書き・コードブロックは不要）\n" +
    "- 見出しがある場合は「## 見出し」の形式を保つこと\n" +
    "- 全体で400〜800字程度を目安にすること\n" +
    `- ${modeInstruction}`;

  const membersBlock =
    members.length > 0
      ? "この世界観を使っているキャラクター:\n" +
        members
          .map((c) => `- ${c.sheet.name || "無名のキャラクター"}${c.sheet.summary.trim() ? `: ${c.sheet.summary.trim()}` : ""}`)
          .join("\n")
      : "";

  const user = [
    `世界観の名前: ${name}`,
    "",
    "現在の説明:",
    description || "(まだ何も書かれていません)",
    ...(membersBlock ? ["", membersBlock] : []),
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** World-setting management view — list + editor, mirrors CharactersView's layout (sidebar list + create, right-hand editor panel). */
export function WorldsView() {
  const { language } = useAppSettings();
  const firstRun = firstRunMessages[language];
  const storageText = storageMessages[language];
  const [worlds, setWorlds] = useState<WorldSetting[]>(() => listWorlds());
  // "load": stored worlds could not be read. "save": the last create/edit/delete could not be persisted.
  const [storageError, setStorageError] = useState<"load" | "save" | null>(() => (worldsLoadFailed() ? "load" : null));
  const [characters, setCharacters] = useState<Character[]>(() => listCharacters());
  const [selectedId, setSelectedId] = useState<string | null>(() => listWorlds()[0]?.id ?? null);
  const [draft, setDraft] = useState<WorldSetting | null>(null);
  const [newName, setNewName] = useState("");
  const newNameInputRef = useRef<HTMLInputElement>(null);
  const [enrichBusy, setEnrichBusy] = useState(false);
  const [enrichError, setEnrichError] = useState<string | null>(null);
  const selectedRef = useRef(selectedId);
  const loadedRef = useRef<WorldSetting | null>(null);

  // Keep the sidebar list in sync with storage (this tab or another).
  useEffect(() => {
    const refresh = () => {
      setWorlds(listWorlds());
      const loadFailed = worldsLoadFailed();
      setStorageError((prev) => (loadFailed ? "load" : prev === "load" ? null : prev));
      const found = getWorld(selectedRef.current);
      const previous = loadedRef.current;
      const editing = draftRef.current;
      const next = found && dirtyRef.current && editing && previous ? {
        ...found,
        name: editing.name === previous.name ? found.name : editing.name,
        description: editing.description === previous.description ? found.description : editing.description,
      } : found ?? null;
      loadedRef.current = found ?? null;
      setCurrentDraft(next);
      if (!found) cancelAutoSave();
    };
    const unsubscribe = subscribeWorlds(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // Track characters so the "所属キャラクター" panel stays live as characters
  // are created/edited/re-assigned elsewhere.
  useEffect(() => {
    const refresh = () => setCharacters(listCharacters());
    const unsubscribe = subscribeCharacters(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // --- Auto-save -------------------------------------------------------
  // Same pattern as CharactersView: user edits (updateDraft) persist after a
  // short debounce, `dirtyRef` keeps programmatic draft loads from re-saving,
  // and pending edits are flushed on selection change / unmount.
  const draftRef = useRef<WorldSetting | null>(null);
  const dirtyRef = useRef(false);
  const autoSaveTimer = useRef<number | undefined>(undefined);

  function setCurrentDraft(next: WorldSetting | null) {
    draftRef.current = next;
    setDraft(next);
  }

  function flushAutoSave() {
    if (autoSaveTimer.current) {
      window.clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = undefined;
    }
    const current = draftRef.current;
    if (!dirtyRef.current || !current) return;
    // Never persist a nameless world; stay dirty so the save happens as soon
    // as a name is typed again.
    if (!current.name.trim()) return;
    dirtyRef.current = false;
    if (!saveWorld(current)) {
      // Keep the edits pending so the next change retries the save.
      dirtyRef.current = true;
      setStorageError("save");
      return;
    }
    setStorageError(null);
    setWorlds(listWorlds());
  }

  function scheduleAutoSave() {
    dirtyRef.current = true;
    if (autoSaveTimer.current) window.clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = window.setTimeout(flushAutoSave, 600);
  }

  function cancelAutoSave() {
    dirtyRef.current = false;
    if (autoSaveTimer.current) {
      window.clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = undefined;
    }
  }

  // Flush pending edits when the view unmounts (e.g. switching tabs).
  useEffect(() => () => {
    flushAutoSave();
    draftRef.current = null;
  }, []);
  useEffect(() => {
    window.addEventListener('tc-town:before-restore', flushAutoSave);
    return () => window.removeEventListener('tc-town:before-restore', flushAutoSave);
  }, []);

  // Load a fresh editable draft whenever the selection changes.
  useEffect(() => {
    // Persist any still-debouncing edits to the previous world first.
    flushAutoSave();
    if (!selectedId) {
      setCurrentDraft(null);
      return;
    }
    const found = getWorld(selectedId);
    loadedRef.current = found ?? null;
    setCurrentDraft(found ? { ...found } : null);
    setEnrichError(null);
  }, [selectedId]);

  const members = draft ? characters.filter((c) => c.worldId === draft.id) : [];

  function selectWorld(id: string | null) {
    selectedRef.current = id;
    setSelectedId(id);
  }

  function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    const world = createWorld(name);
    if (!getWorld(world.id)) {
      // Keep the typed name so the user can retry once storage is available.
      setStorageError("save");
      return;
    }
    setStorageError(null);
    setNewName("");
    setWorlds(listWorlds());
    selectWorld(world.id);
  }

  function updateDraft<K extends keyof WorldSetting>(key: K, value: WorldSetting[K]) {
    const current = draftRef.current;
    if (!current) return;
    setCurrentDraft({ ...current, [key]: value });
    scheduleAutoSave();
  }

  function handleDelete() {
    if (!draft) return;
    const ok = window.confirm(`「${draft.name || "無題の世界"}」を削除しますか？この操作は取り消せません。`);
    if (!ok) return;
    // Drop any pending auto-save so the deleted world can't be resurrected by
    // a debounced write firing after the delete.
    cancelAutoSave();
    if (!deleteWorld(draft.id)) {
      setStorageError("save");
      return;
    }
    setStorageError(null);
    selectWorld(null);
    setWorlds(listWorlds());
  }

  function handleInsertTemplate() {
    if (!draft || draft.description.trim()) return;
    updateDraft("description", DESCRIPTION_TEMPLATE);
  }

  function isCurrentDraft(original: WorldSetting) {
    const current = draftRef.current;
    return selectedRef.current === original.id
      && current?.id === original.id
      && current.name === original.name
      && current.description === original.description;
  }

  async function handleEnrich() {
    if (!draft || enrichBusy) return;
    setEnrichBusy(true);
    setEnrichError(null);
    try {
      const messages = buildEnrichMessages(draft, members);
      const result = await requestChatCompletion(undefined, messages, { task: "world" });
      if (!isCurrentDraft(draft)) return;
      const cleaned = result.trim();
      if (!cleaned) throw new Error("AIから応答がありませんでした。");
      updateDraft("description", cleaned);
    } catch (error) {
      if (!isCurrentDraft(draft)) return;
      setEnrichError(`AIでのふくらませに失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setEnrichBusy(false);
    }
  }

  return (
    <div class="wv-root">
      <aside class="wv-sidebar">
        <div class="wv-create">
          <input
            ref={newNameInputRef}
            class="wv-input"
            type="text"
            placeholder="新しい世界観の名前"
            value={newName}
            onInput={(e) => setNewName(inputValue(e))}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCreate();
            }}
          />
          <button class="wv-btn wv-btn-accent" type="button" onClick={handleCreate} disabled={!newName.trim()}>
            <Plus size={16} />
            作成
          </button>
        </div>

        <div class="wv-list">
          {worlds.map((w) => (
            <button
              key={w.id}
              type="button"
              class={"wv-list-item" + (w.id === selectedId ? " is-active" : "")}
              onClick={() => selectWorld(w.id)}
            >
              <span class="wv-list-icon">
                <Globe size={18} />
              </span>
              <span class="wv-list-meta">
                <span class="wv-list-name">{w.name || "無題の世界"}</span>
                <span class="wv-list-summary">{w.description || "（説明なし）"}</span>
              </span>
            </button>
          ))}
        </div>
      </aside>

      <main class="wv-main">
        {storageError && (
          <p class="wv-status wv-status-error wv-storage-error" role="alert">
            {storageError === "load" ? storageText.loadError : storageText.saveError}
          </p>
        )}
        {!draft ? (
          <div class="wv-placeholder">
            <span class="wv-placeholder-icon">
              <Globe size={40} />
            </span>
            {worlds.length === 0 ? (
              <>
                <p>{firstRun.worlds}</p>
                <button
                  class="wv-btn wv-btn-accent"
                  type="button"
                  onClick={() => newNameInputRef.current?.focus()}
                >
                  {firstRun.createWorld}
                </button>
              </>
            ) : (
              <p>左のリストから世界観を選ぶか、新しく作成してください。</p>
            )}
          </div>
        ) : (
          <section class="wv-panel">
            <header class="wv-panel-head">
              <div class="wv-panel-title">
                <Globe size={22} />
                <h2>{draft.name || "無題の世界"}</h2>
              </div>
              <div class="wv-panel-actions">
                <span class="wv-autosave-hint">変更は自動保存されます</span>
                <button class="wv-btn wv-btn-danger" type="button" onClick={handleDelete}>
                  <Trash2 size={16} />
                  削除
                </button>
              </div>
            </header>

            <div class="wv-field">
              <label class="wv-label">名前</label>
              <input
                class="wv-input"
                type="text"
                value={draft.name}
                onInput={(e) => updateDraft("name", inputValue(e))}
              />
            </div>

            <div class="wv-field">
              <div class="wv-field-head">
                <label class="wv-label">説明</label>
                <div class="wv-desc-actions">
                  {!draft.description.trim() && (
                    <button class="wv-btn wv-btn-sm wv-btn-tonal" type="button" onClick={handleInsertTemplate}>
                      <FileText size={14} />
                      テンプレートを挿入
                    </button>
                  )}
                  <button
                    class="wv-btn wv-btn-sm wv-btn-accent"
                    type="button"
                    onClick={() => void handleEnrich()}
                    disabled={enrichBusy}
                  >
                    {enrichBusy ? <span class="spinner" /> : <Sparkles size={14} />}
                    {enrichBusy ? "ふくらませ中..." : "AIでふくらませる"}
                  </button>
                </div>
              </div>
              <textarea
                class="wv-textarea"
                rows={16}
                placeholder="時代、場所、社会、雰囲気、ルールなど自由に記述してください"
                value={draft.description}
                onInput={(e) => updateDraft("description", inputValue(e))}
              />
              {enrichError && <p class="wv-status wv-status-error">{enrichError}</p>}
            </div>

            <div class="wv-field">
              <label class="wv-label wv-label-icon">
                <Users size={14} />
                所属キャラクター
              </label>
              {members.length === 0 ? (
                <div class="wv-empty-state wv-empty-state-inline">
                  <Users size={18} />
                  <p class="wv-empty wv-empty-inline">
                    この世界観を使うキャラクターはまだいません。キャラクター画面の「世界観」欄で選べます。
                  </p>
                </div>
              ) : (
                <div class="wv-members">
                  {members.map((c) => (
                    <div key={c.id} class="wv-member">
                      <CharacterAvatar decorative character={c} size={48} />
                      <span class="wv-member-name">{c.sheet.name || "無名のキャラクター"}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

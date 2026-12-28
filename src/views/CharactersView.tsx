import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Plus,
  Trash2,
  Send,
  Sparkles,
  MessageCircle,
  Download,
  Upload,
  Gauge,
  Lightbulb,
  WandSparkles,
  Wand,
  Share2,
  Copy,
  Check,
} from "lucide-preact";
import type { Character, CharacterSheet, ChatMessage } from "../types";
import {
  createCharacter,
  deleteCharacter,
  getCharacter,
  listCharacters,
  saveCharacter,
  subscribeCharacters,
} from "../lib/characterStorage";
import {
  getPublishState,
  publishCharacter,
  shareLinkForCid,
  subscribePublished,
  unpublishCharacter,
  type PublishState,
} from "../lib/catalog";
import {
  CHARACTER_AXES,
  evaluateCharacterSheet,
  getLatestCharacterEvaluation,
  type CharacterEvaluationRecord,
} from "../lib/characterEvaluation";
import {
  buildCharacterExportFile,
  downloadCharacterExport,
  importExportedCharacters,
  importWorldSettings,
  parseCharacterImport,
} from "../lib/exportImport";
import { autoFillCharacterSheet, improveCharacterSheetField, sendInterviewMessage } from "../lib/growth";
import { MarkdownText } from "../lib/markdown";
import { resolveVoice } from '@tik-choco/mistai/llm-config';

import { listWorlds, subscribeWorlds, type WorldSetting } from "../lib/worlds";
import { CharacterAvatar } from "../components/CharacterAvatar";
import { AvatarPicker } from "../components/AvatarPicker";
import { TwoPaneModelPicker, ChoicePicker, useLlmConfig, resolveTtsVoiceOptions, buildTtsVoiceOptionValues } from '@tik-choco/mistai/preact';
import { fetchVoices } from '@tik-choco/mistai';
import { roomIdFromBaseUrl } from '@tik-choco/mistai/llm-config';
import { rooms } from '../lib/network';
import { localSettingsAdapter, loadProviderSettings } from '../lib/llmSettings';
import { useAppSettings } from '../hooks/useAppSettings';
import { requestNavigate } from "../lib/navigation";
import { fill, sessionTitle, setPendingChatCharacterId, setPendingChatSessionId } from "./ChatView";
import { getSession, listSessions } from "../lib/conversation";
import { aiMessages } from '../i18n/ai';
import characterMessages from "../i18n/characters.json";
import axisMessages from "../i18n/characterEvaluationAxes.json";
import worldMessages from "../i18n/worlds.json";
import catalogMessages from "../i18n/catalog.json";
import importMessages from "../i18n/characterImport.json";
import firstRunMessages from "../i18n/firstRun.json";
import "../styles/characters.css";

interface SheetFieldDef {
  key: Exclude<keyof CharacterSheet, "name">;
  rows: number;
}

const SHEET_FIELDS: SheetFieldDef[] = [
  { key: "summary", rows: 2 },
  { key: "persona", rows: 6 },
  { key: "speechStyle", rows: 3 },
  { key: "likes", rows: 3 },
  { key: "relationships", rows: 3 },
  { key: "notes", rows: 3 },
];

interface InterviewMsg {
  role: "user" | "assistant";
  content: string;
}

function inputValue(event: Event): string {
  return (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
}

// --- Publish-suggestion banner dismissal ------------------------------------
// Persisted as a JSON string array of character ids so a "あとで" dismissal
// (or a successful publish) hides the ひろば suggestion banner for that
// character permanently, even across reloads. Parsed defensively — same
// pattern as lib/appSettings.ts's loadAppSettings.
const PUBLISH_PROMPT_DISMISSED_KEY = "tc-town:publish-prompt-dismissed-v1";

function loadDismissedPublishPrompts(): string[] {
  try {
    const raw = localStorage.getItem(PUBLISH_PROMPT_DISMISSED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function markPublishPromptDismissed(characterId: string): void {
  const dismissed = loadDismissedPublishPrompts();
  if (dismissed.includes(characterId)) return;
  dismissed.push(characterId);
  localStorage.setItem(PUBLISH_PROMPT_DISMISSED_KEY, JSON.stringify(dismissed));
}

const BACKUP_PROMPT_KEY_PREFIX = "tc-town:character-backup-prompt:";

/** The most recently active conversation that has messages and still seats one of these characters. */
async function findRecentConversation(characters: Character[]) {
  for (const session of listSessions()) {
    const character = session.participantIds
      .map((id) => characters.find((c) => c.id === id))
      .find((c): c is Character => c !== undefined);
    if (!character) continue;
    const conversation = await getSession(session.id);
    if (conversation?.transcript.length) return { session, character };
  }
  return null;
}

export function CharactersView({ focusName = false, savedCharacterId }: { focusName?: boolean; savedCharacterId?: string } = {}) {
  const { language } = useAppSettings();
  const firstRun = firstRunMessages[language];
  const imports = importMessages[language];
  const messages = characterMessages[language];
  const axes: Record<string, string> = axisMessages[language];
  const t = aiMessages(language);
  const [characters, setCharacters] = useState<Character[]>(() => listCharacters());
  const [selectedId, setSelectedId] = useState<string | null>(() => listCharacters()[0]?.id ?? null);
  const [recentConversation, setRecentConversation] =
    useState<Awaited<ReturnType<typeof findRecentConversation>>>(null);
  useEffect(() => {
    let active = true;
    setRecentConversation(null);
    void findRecentConversation(characters).then((recent) => {
      if (active) setRecentConversation(recent);
    });
    return () => { active = false; };
  }, [characters]);
  const [failedAvatar, setFailedAvatar] = useState<Character["avatar"]>(null);
  const [draft, setDraft] = useState<Character | null>(null);
  const [newName, setNewName] = useState("");
  const [createStatus, setCreateStatus] = useState<"characterSaved" | "characterSaveFailed" | null>(null);
  const [confirmedCharacterId, setConfirmedCharacterId] = useState<string | null>(null);
  const confirmedCharacter = characters.find((character) => character.id === confirmedCharacterId);
  useEffect(() => {
    if (!savedCharacterId) return;
    setSelectedId(savedCharacterId);
    setConfirmedCharacterId(savedCharacterId);
    setCreateStatus("characterSaved");
  }, [savedCharacterId]);
  const newNameInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusName) newNameInputRef.current?.focus();
  }, [focusName]);

  const [interviewMsgs, setInterviewMsgs] = useState<InterviewMsg[]>([]);
  const [interviewInput, setInterviewInput] = useState("");
  const [interviewing, setInterviewing] = useState(false);
  const [interviewChoices, setInterviewChoices] = useState<string[] | null>(null);
  const [changedFields, setChangedFields] = useState<Set<string>>(new Set());
  const highlightTimer = useRef<number | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const interviewInputRef = useRef<HTMLTextAreaElement>(null);

  const [autoFillBusy, setAutoFillBusy] = useState(false);
  const [autoFillError, setAutoFillError] = useState<string | null>(null);
  const [improvingField, setImprovingField] = useState<SheetFieldDef["key"] | null>(null);
  const [improveError, setImproveError] = useState<string | null>(null);

  const [handledBackupIds, setHandledBackupIds] = useState<string[]>([]);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importError, setImportError] = useState<"invalidJson" | "jsonImportFailed" | null>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);

  const [publishState, setPublishState] = useState<PublishState | null>(null);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  const [publishPromptDismissed, setPublishPromptDismissed] = useState(false);

  const { config: llmConfig } = useLlmConfig();
  const resolvedTts = useMemo(() => resolveVoice(llmConfig, 'tts'), [llmConfig]);
  const [voiceOptions, setVoiceOptions] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    if (!resolvedTts) { setVoiceOptions([]); return; }
    const room = roomIdFromBaseUrl(resolvedTts.baseUrl);
    if (room) {
      const consumer = rooms.roomConsumer(room);
      const refresh = () => setVoiceOptions(resolveTtsVoiceOptions({ engine: 'network', consumerStatus: consumer.status, fetchedApiVoices: [] }));
      refresh(); void consumer.connect(room);
      return consumer.onStatusChange(refresh);
    }
    void fetchVoices(resolvedTts.baseUrl, resolvedTts.apiKey).then(voices => { if (!cancelled) setVoiceOptions(resolveTtsVoiceOptions({ engine: 'api', fetchedApiVoices: voices })); });
    return () => { cancelled = true; };
  }, [resolvedTts?.baseUrl, resolvedTts?.apiKey]);

  const [worlds, setWorlds] = useState<WorldSetting[]>(() => listWorlds());

  const [evalRecord, setEvalRecord] = useState<CharacterEvaluationRecord | null>(null);
  const [evalBusy, setEvalBusy] = useState(false);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [sidebarScores, setSidebarScores] = useState<Record<string, number>>({});

  // Keep the sidebar list in sync with storage (this tab or another).
  useEffect(() => {
    const refresh = () => setCharacters(listCharacters());
    const unsubscribe = subscribeCharacters(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // Keep the world picker in sync with the Worlds view (this tab or another).
  useEffect(() => {
    const refresh = () => setWorlds(listWorlds());
    const unsubscribe = subscribeWorlds(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // Keep the sidebar's completeness badges in sync with whatever's been
  // evaluated so far (recomputed whenever the character set changes).
  useEffect(() => {
    const map: Record<string, number> = {};
    for (const c of characters) {
      const rec = getLatestCharacterEvaluation(c.id);
      if (rec) map[c.id] = rec.overallScore;
    }
    setSidebarScores(map);
  }, [characters]);

  // Keep the selected character's publish/share state in sync — with the
  // domain layer's own auto-republish-on-edit (see lib/catalog.ts), with
  // publish/unpublish actions from this view, and with other tabs.
  useEffect(() => {
    const refresh = () => setPublishState(selectedId ? getPublishState(selectedId) : null);
    refresh();
    const unsubscribe = subscribePublished(refresh);
    return unsubscribe;
  }, [selectedId]);

  useEffect(
    () => () => {
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  // --- Auto-save -------------------------------------------------------
  // User edits (updateSheet/updateTop) are persisted automatically after a
  // short debounce instead of via an explicit save button. `dirtyRef`
  // distinguishes user edits from programmatic draft loads (selection change,
  // import refresh, interview results — the interview flow already saves to
  // storage itself), so those never re-save or bump `updatedAt`.
  const draftRef = useRef<Character | null>(null);
  draftRef.current = draft;
  const dirtyRef = useRef(false);
  const autoSaveTimer = useRef<number | undefined>(undefined);

  function flushAutoSave() {
    if (autoSaveTimer.current) {
      window.clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = undefined;
    }
    const current = draftRef.current;
    if (!dirtyRef.current || !current) return;
    // Never persist a nameless character; stay dirty so the save happens as
    // soon as a name is typed again.
    if (!current.sheet.name.trim()) return;
    dirtyRef.current = false;
    saveCharacter(current);
    setCharacters(listCharacters());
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
  useEffect(() => flushAutoSave, []);

  useEffect(() => {
    const beforeRestore = () => flushAutoSave();
    window.addEventListener('tc-town:before-restore', beforeRestore);
    return () => window.removeEventListener('tc-town:before-restore', beforeRestore);
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!selectedId || dirtyRef.current) return;
      if (event.key === 'tc-town:characters') {
        const character = getCharacter(selectedId);
        setDraft(character ? structuredCloneCharacter(character) : null);
      }
      if (event.key === 'tc-town:character-evaluations') setEvalRecord(getLatestCharacterEvaluation(selectedId));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [selectedId]);

  // Load a fresh editable draft whenever the selection changes, and reset the
  // interview panel to the new character.
  useEffect(() => {
    // Persist any still-debouncing edits to the previous character first.
    flushAutoSave();
    if (!selectedId) {
      setDraft(null);
      return;
    }
    const found = getCharacter(selectedId);
    setDraft(found ? structuredCloneCharacter(found) : null);
    setInterviewMsgs([]);
    setInterviewInput("");
    setInterviewChoices(null);
    setChangedFields(new Set());
    setEvalRecord(found ? getLatestCharacterEvaluation(found.id) : null);
    setEvalError(null);
    setEvalBusy(false);
    setAutoFillError(null);
    setImproveError(null);
    setPublishError(null);
    setLinkCopied(false);
    setPublishPromptDismissed(found ? loadDismissedPublishPrompts().includes(found.id) : false);
  }, [selectedId]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [interviewMsgs]);

  function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    const isFirst = listCharacters().length === 0;
    const character = createCharacter(name);
    const savedCharacters = listCharacters();
    if (!savedCharacters.some((saved) => saved.id === character.id)) {
      setCreateStatus("characterSaveFailed");
      return;
    }
    setCreateStatus(isFirst ? "characterSaved" : null);
    setConfirmedCharacterId(isFirst ? character.id : null);
    setNewName("");
    setCharacters(savedCharacters);
    setSelectedId(character.id);
  }

  function openConversation(characterId: string) {
    setPendingChatCharacterId(characterId);
    requestNavigate("chat");
  }

  function updateSheet(key: keyof CharacterSheet, value: string) {
    setDraft((prev) => (prev ? { ...prev, sheet: { ...prev.sheet, [key]: value } } : prev));
    scheduleAutoSave();
  }

  function updateTop<K extends keyof Character>(key: K, value: Character[K]) {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    scheduleAutoSave();
  }

  async function handleDelete() {
    if (!draft || publishBusy) return;
    const { id } = draft;
    const name = draft.sheet.name || messages.unnamed;
    const shared = getPublishState(id) !== null;
    let message = fill(messages.deleteConfirm, { name });
    if (shared) message += `\n\n${messages.deleteConfirmShared}`;
    if (!window.confirm(message)) return;
    setDeleteError(null);
    // Once the character is gone nothing here can stop sharing it, so stop
    // first and keep the character (and any pending edits) if that fails.
    if (shared) {
      setPublishBusy(true);
      try {
        await unpublishCharacter(id);
      } catch (error) {
        setDeleteError(fill(messages.deleteShareError, { name, error: error instanceof Error ? error.message : String(error) }));
        return;
      } finally {
        setPublishBusy(false);
      }
    }
    // Drop any pending auto-save so the deleted character can't be resurrected
    // by a debounced write firing after the delete. Another character may have
    // been selected while sharing was being stopped; leave its edits alone.
    if (draftRef.current?.id === id) cancelAutoSave();
    deleteCharacter(id);
    setCreateStatus(null);
    setSelectedId((current) => (current === id ? null : current));
    setCharacters(listCharacters());
  }

  async function handleEvaluate() {
    if (!draft) return;
    flushAutoSave();
    setEvalBusy(true);
    setEvalError(null);
    try {
      const record = await evaluateCharacterSheet(draft);
      setEvalRecord(record);
      setSidebarScores((prev) => ({ ...prev, [draft.id]: record.overallScore }));
    } catch (error) {
      setEvalError(error instanceof Error ? error.message : String(error));
    } finally {
      setEvalBusy(false);
    }
  }

  async function handleAutoFill() {
    if (!draft || autoFillBusy) return;
    flushAutoSave();
    setAutoFillBusy(true);
    setAutoFillError(null);
    try {
      const result = await autoFillCharacterSheet(draft);
      if (result.changed.length > 0) {
        const finalSheet = result.character.sheet;
        const order = SHEET_FIELDS.map((f) => f.key).filter((k) => result.changed.includes(k));
        // Reveal fields one at a time (rather than all at once) so it reads
        // as the AI "filling them in", matching the interview's live feel —
        // the character is already saved in full, this only staggers the draft.
        for (let i = 0; i < order.length; i++) {
          if (i > 0) await new Promise((resolve) => window.setTimeout(resolve, 220));
          const key = order[i];
          setDraft((prev) => (prev ? { ...prev, sheet: { ...prev.sheet, [key]: finalSheet[key] } } : prev));
          flagChanged([key]);
        }
        setCharacters(listCharacters());
      }
    } catch (error) {
      setAutoFillError(error instanceof Error ? error.message : String(error));
    } finally {
      setAutoFillBusy(false);
    }
  }

  async function handleImproveField(field: SheetFieldDef["key"]) {
    if (!draft || improvingField) return;
    flushAutoSave();
    setImprovingField(field);
    setImproveError(null);
    try {
      const result = await improveCharacterSheetField(draft, field);
      if (result.changed.length > 0) {
        setDraft(structuredCloneCharacter(result.character));
        setCharacters(listCharacters());
        flagChanged(result.changed);
      }
    } catch (error) {
      setImproveError(error instanceof Error ? error.message : String(error));
    } finally {
      setImprovingField(null);
    }
  }

  function hideBackupPrompt(characterId: string) {
    setHandledBackupIds((ids) => ids.includes(characterId) ? ids : [...ids, characterId]);
    try {
      localStorage.setItem(BACKUP_PROMPT_KEY_PREFIX + characterId, "1");
    } catch {
      // Keep the notice hidden in this view if storage is full.
    }
  }

  async function handleExportCharacter() {
    if (!draft) return;
    setExportBusy(true);
    setExportError(null);
    try {
      const file = await buildCharacterExportFile(draft);
      downloadCharacterExport(file);
      hideBackupPrompt(draft.id);
    } catch (error) {
      setExportError(fill(messages.exportError, { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setExportBusy(false);
    }
  }

  // "非公開" -> unpublish; "unlisted"/"public" -> (re)publish with that
  // visibility. publishCharacter uploads the payload (+ VRM bytes, if any) to
  // P2P storage and can fail offline, so a failure reverts the selection back
  // to whatever was in effect before rather than leaving the UI showing a
  // state that was never actually applied.
  async function handlePublishChange(next: "private" | "unlisted" | "public") {
    if (!draft || publishBusy) return;
    // Persist pending edits first so what gets published matches the editor.
    flushAutoSave();
    const previous = publishState;
    setPublishBusy(true);
    setPublishError(null);
    try {
      if (next === "private") {
        await unpublishCharacter(draft.id);
        setPublishState(null);
      } else {
        const state = await publishCharacter(draft.id, next);
        setPublishState(state);
        // A successful publish (from either the share section or the
        // suggestion banner) hides the banner for this character for good —
        // even if it's later unpublished again.
        markPublishPromptDismissed(draft.id);
        setPublishPromptDismissed(true);
      }
    } catch (error) {
      setPublishError(fill(messages.shareError, { error: error instanceof Error ? error.message : String(error) }));
      setPublishState(previous);
    } finally {
      setPublishBusy(false);
    }
  }

  function handleDismissPublishPrompt() {
    if (!draft) return;
    markPublishPromptDismissed(draft.id);
    setPublishPromptDismissed(true);
  }

  async function handleCopyShareLink() {
    if (!publishState) return;
    try {
      await navigator.clipboard.writeText(shareLinkForCid(publishState.cid));
      setLinkCopied(true);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setLinkCopied(false), 2000);
    } catch (error) {
      setPublishError(fill(messages.copyError, { error: error instanceof Error ? error.message : String(error) }));
    }
  }

  async function handleImportFile(file: File) {
    setImportBusy(true);
    setImportStatus(null);
    setImportError(null);

    let imported;
    try {
      imported = parseCharacterImport(await file.text());
    } catch {
      setImportError("invalidJson");
      setImportBusy(false);
      return;
    }

    try {
      // Persist pending edits so they can't overwrite freshly imported data.
      flushAutoSave();
      // World settings first, so an imported character's worldId resolves immediately.
      importWorldSettings(imported.worlds);
      setWorlds(listWorlds());
      const result = await importExportedCharacters(imported.characters);
      setCharacters(listCharacters());

      // Keep the editor panel showing the freshest data. If nothing was
      // selected yet and this was a single-character file, select it.
      const firstId =
        imported.characters[0] && typeof imported.characters[0].id === "string" ? imported.characters[0].id : null;
      if (!selectedId && imported.characters.length === 1 && firstId) {
        setSelectedId(firstId);
      } else if (selectedId) {
        const refreshed = getCharacter(selectedId);
        setDraft(refreshed ? structuredCloneCharacter(refreshed) : null);
      }

      const notes = [fill(messages.importDone, { added: result.added, updated: result.updated })];
      if (result.skipped) notes.push(fill(messages.importSkipped, { count: result.skipped }));
      if (result.missingVrm) notes.push(fill(messages.importMissingVrm, { count: result.missingVrm }));
      setImportStatus(notes.join(" / "));
    } catch {
      setImportError("jsonImportFailed");
    } finally {
      setImportBusy(false);
    }
  }

  function flagChanged(keys: (keyof CharacterSheet)[]) {
    if (keys.length === 0) return;
    setChangedFields(new Set(keys as string[]));
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setChangedFields(new Set()), 2600);
  }

  async function runInterviewTurn(userText: string) {
    if (!draft || interviewing) return;
    const history: ChatMessage[] = interviewMsgs.map((m) => ({ role: m.role, content: m.content }));
    const withUser = userText ? [...interviewMsgs, { role: "user" as const, content: userText }] : interviewMsgs;
    setInterviewMsgs([...withUser, { role: "assistant", content: "" }]);
    setInterviewInput("");
    setInterviewChoices(null);
    setInterviewing(true);

    const setLastAssistant = (content: string) =>
      setInterviewMsgs((prev) => {
        if (prev.length === 0) return prev;
        const next = prev.slice();
        next[next.length - 1] = { role: "assistant", content };
        return next;
      });

    try {
      const result = await sendInterviewMessage(draft, history, userText, {
        onDelta: (cleaned) => setLastAssistant(cleaned || "…"),
      });
      setLastAssistant(result.reply || messages.noReply);
      if (result.changed.length > 0) {
        setDraft(structuredCloneCharacter(result.character));
        setCharacters(listCharacters());
        flagChanged(result.changed);
      }
      setInterviewChoices(result.choices);
    } catch (error) {
      setLastAssistant(fill(messages.interviewError, { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setInterviewing(false);
    }
  }

  function handleChoiceSelect(choice: string) {
    setInterviewChoices(null);
    void runInterviewTurn(choice);
  }

  function handleChoiceOther() {
    setInterviewChoices(null);
    interviewInputRef.current?.focus();
  }

  function handleInterviewSend() {
    const text = interviewInput.trim();
    if (!text) return;
    void runInterviewTurn(text);
  }

  const sheetHasContent = draft ? SHEET_FIELDS.some((f) => draft.sheet[f.key].trim() !== "") : false;

  // Gentle nudge toward publishing once a character actually has something to
  // show: a name and a persona, not yet published, and not dismissed before.
  const showPublishPrompt =
    !!draft &&
    draft.sheet.name.trim() !== "" &&
    draft.sheet.persona.trim() !== "" &&
    !publishState &&
    !publishPromptDismissed;

  const showBackupPrompt = draft && characters.some((character) => character.id === draft.id) &&
    !handledBackupIds.includes(draft.id) && !localStorage.getItem(BACKUP_PROMPT_KEY_PREFIX + draft.id);

  const importButton = (
    <button
      class="cv-btn"
      type="button"
      onClick={() => importFileInputRef.current?.click()}
      disabled={importBusy}
    >
      <Upload size={16} />
      {importBusy ? imports.importing : imports.importJson}
    </button>
  );
  const importAlert = importError && (
    <p class="cv-status cv-status-error" role="alert">{imports[importError]}</p>
  );

  return (
    <div class="cv-root">
      <aside class="cv-sidebar">
        <div class="cv-create">
          <input
            ref={newNameInputRef}
            class="cv-input"
            type="text"
            placeholder={messages.newNamePlaceholder}
            value={newName}
            onInput={(e) => setNewName(inputValue(e))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.isComposing) handleCreate();
            }}
          />
          <button class="cv-btn cv-btn-accent" type="button" onClick={handleCreate} disabled={!newName.trim()}>
            <Plus size={16} aria-hidden="true" />
            {firstRun.create}
          </button>
        </div>

        <div role="status">
          {createStatus === "characterSaved" && confirmedCharacter &&
            <p class="cv-status">{firstRun.characterSaved}</p>}
        </div>
        {createStatus === "characterSaved" && confirmedCharacter && (
          <div class="cv-status">
            <button class="cv-btn cv-btn-accent" type="button" onClick={() => openConversation(confirmedCharacter.id)}>
              <MessageCircle size={16} aria-hidden="true" />
              {messages.talk}
            </button>
          </div>
        )}
        {createStatus === "characterSaveFailed" &&
          <p class="cv-status cv-status-error" role="alert">{firstRun.characterSaveFailed}</p>}
        {characters.length > 0 && <div class="cv-import-row">{importButton}</div>}
        <input
          ref={importFileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void handleImportFile(file);
          }}
        />
        {importStatus && <p class="cv-status">{importStatus}</p>}
        {characters.length > 0 && importAlert}

        {recentConversation && (
          <div class="cv-continue">
            <button
              type="button"
              class="cv-continue-btn"
              onClick={() => {
                setPendingChatSessionId(recentConversation.session.id);
                requestNavigate("chat");
              }}
            >
              <CharacterAvatar decorative character={recentConversation.character} size={32} />
              <span class="cv-list-meta">
                <span class="cv-list-name">
                  {fill(messages.continueConversation, { name: recentConversation.character.sheet.name || messages.unnamed })}
                </span>
                <span class="cv-list-summary">{sessionTitle(recentConversation.session.title, language)}</span>
              </span>
              <MessageCircle size={16} aria-hidden="true" />
            </button>
          </div>
        )}

        <div class="cv-list">
          {characters.map((c) => (
            <button
              key={c.id}
              type="button"
              class={"cv-list-item" + (c.id === selectedId ? " is-active" : "")}
              onClick={() => setSelectedId(c.id)}
            >
              <CharacterAvatar decorative character={c} size={40} />
              <span class="cv-list-meta">
                <span class="cv-list-name">{c.sheet.name || messages.unnamed}</span>
                <span class="cv-list-summary">{c.sheet.summary || messages.noDescription}</span>
              </span>
              {sidebarScores[c.id] !== undefined && (
                <span class="cv-eval-badge" title={messages.evaluationScore}>
                  {sidebarScores[c.id]}
                </span>
              )}
            </button>
          ))}
        </div>
      </aside>

      <main class="cv-main">
        {!draft ? (
          <div class="cv-placeholder">
            <span class="cv-placeholder-icon">
              <MessageCircle size={40} />
            </span>
            {characters.length === 0 ? (
              <>
                <p>{firstRun.characters}</p>
                <button
                  class="cv-btn cv-btn-accent"
                  type="button"
                  onClick={() => newNameInputRef.current?.focus()}
                >
                  {firstRun.createCharacter}
                </button>
                {importButton}
                {importAlert}
              </>
            ) : (
              <p>{messages.selectPrompt}</p>
            )}
          </div>
        ) : (
          <div class="cv-editor-grid">
            <section class="cv-panel cv-sheet">
              <header class="cv-panel-head">
                <div class="cv-panel-title">
                  <CharacterAvatar decorative character={draft} size={48} onLoadFailureChange={setFailedAvatar} />
                  <h2>{draft.sheet.name || messages.unnamed}</h2>
                </div>
                <div class="cv-panel-actions">
                  <button
                    class="cv-btn cv-btn-accent"
                    type="button"
                    onClick={() => openConversation(draft.id)}
                  >
                    <MessageCircle size={16} aria-hidden="true" />
                    {messages.talk}
                  </button>
                  <span class="cv-autosave-hint">{messages.autosave}</span>
                  <button
                    class="cv-btn cv-btn-tonal"
                    type="button"
                    onClick={() => void handleAutoFill()}
                    disabled={autoFillBusy || !draft.sheet.name.trim()}
                    title={
                      sheetHasContent
                        ? messages.autoFillImproveHint
                        : messages.autoFillCreateHint
                    }
                  >
                    <WandSparkles size={16} />
                    {autoFillBusy ? messages.autoFilling : sheetHasContent ? messages.autoFillImprove : messages.autoFillCreate}
                  </button>
                  <button
                    class="cv-btn cv-btn-tonal"
                    type="button"
                    onClick={() => void handleExportCharacter()}
                    disabled={exportBusy}
                  >
                    <Download size={16} />
                    {exportBusy ? messages.exporting : messages.export}
                  </button>
                  <button class="cv-btn cv-btn-danger" type="button" onClick={() => void handleDelete()} disabled={publishBusy}>
                    <Trash2 size={16} />
                    {messages.delete}
                  </button>
                </div>
              </header>
              {deleteError && <p class="cv-status cv-status-error" role="alert">{deleteError}</p>}
              {exportError && <p class="cv-status cv-status-error">{exportError}</p>}
              {autoFillError && <p class="cv-status cv-status-error">{fill(messages.autoFillError, { error: autoFillError })}</p>}
              {improveError && <p class="cv-status cv-status-error">{fill(messages.improveError, { error: improveError })}</p>}

              {showBackupPrompt && (
                <div class="cv-notice">
                  <p class="cv-notice-text">{messages.backupNotice}</p>
                  <div class="cv-notice-actions">
                    <button class="cv-btn cv-btn-tonal" type="button" disabled={exportBusy}
                      onClick={() => void handleExportCharacter()}>
                      <Download size={16} aria-hidden="true" />
                      {messages.exportBackup}
                    </button>
                    <button class="cv-link-btn" type="button" onClick={() => hideBackupPrompt(draft.id)}>
                      {messages.dismissBackup}
                    </button>
                  </div>
                </div>
              )}

              {showPublishPrompt && (
                <div class="cv-notice">
                  <p class="cv-notice-text">{messages.publishPrompt}</p>
                  <div class="cv-notice-actions">
                    <button
                      class="cv-btn cv-btn-accent"
                      type="button"
                      onClick={() => void handlePublishChange("public")}
                      disabled={publishBusy}
                    >
                      {publishBusy ? <span class="spinner" /> : <Share2 size={14} />}
                      {messages.publish}
                    </button>
                    <button
                      class="cv-link-btn"
                      type="button"
                      onClick={handleDismissPublishPrompt}
                      disabled={publishBusy}
                    >
                      {messages.later}
                    </button>
                  </div>
                </div>
              )}

              <div class="cv-share-section">
                <div class="cv-share-head">
                  <span class="cv-label cv-label-icon">
                    <Share2 size={14} />
                    {messages.share}
                  </span>
                  {publishBusy && <span class="spinner" />}
                </div>

                {!publishState ? (
                  <div class="cv-share-actions">
                    <button
                      class="cv-btn cv-btn-accent"
                      type="button"
                      onClick={() => void handlePublishChange("public")}
                      disabled={publishBusy}
                    >
                      <Share2 size={16} />
                      {messages.publish}
                    </button>
                    <button
                      class="cv-link-btn"
                      type="button"
                      onClick={() => void handlePublishChange("unlisted")}
                      disabled={publishBusy}
                    >
                      {messages.shareLinkOnly}
                    </button>
                  </div>
                ) : (
                  <div class="cv-share-published">
                    <span class="cv-share-chip">
                      {publishState.visibility === "public" ? messages.published : messages.sharedLinkOnly}
                    </span>
                    <div class="cv-share-link-row">
                      <input
                        class="cv-input cv-share-link-input"
                        type="text"
                        readOnly
                        value={shareLinkForCid(publishState.cid)}
                      />
                      <button class="cv-btn cv-btn-tonal" type="button" onClick={() => void handleCopyShareLink()}>
                        {linkCopied ? <Check size={14} /> : <Copy size={14} />}
                        {linkCopied ? messages.copied : messages.copy}
                      </button>
                    </div>
                    <div class="cv-share-actions cv-share-actions-secondary">
                      {publishState.visibility === "public" ? (
                        <>
                          <button
                            class="cv-link-btn"
                            type="button"
                            onClick={() => void handlePublishChange("unlisted")}
                            disabled={publishBusy}
                          >
                            {messages.makeLinkOnly}
                          </button>
                          <button
                            class="cv-link-btn cv-link-btn-danger"
                            type="button"
                            onClick={() => void handlePublishChange("private")}
                            disabled={publishBusy}
                          >
                            {messages.unpublish}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            class="cv-link-btn"
                            type="button"
                            onClick={() => void handlePublishChange("public")}
                            disabled={publishBusy}
                          >
                            {messages.publish}
                          </button>
                          <button
                            class="cv-link-btn cv-link-btn-danger"
                            type="button"
                            onClick={() => void handlePublishChange("private")}
                            disabled={publishBusy}
                          >
                            {messages.stopSharing}
                          </button>
                        </>
                      )}
                    </div>
                    <p class="cv-share-updated">
                      {fill(messages.lastPublished, { date: new Date(publishState.updatedAt).toLocaleString(language) })}
                    </p>
                  </div>
                )}
                {publishState?.vrmWithheld && (
                  <p class="cv-status">{catalogMessages[language].publishVrmWithheld}</p>
                )}
                {publishError && <p class="cv-status cv-status-error">{publishError}</p>}
              </div>

              <div class="cv-field">
                <label class="cv-label">{messages.avatar}</label>
                <AvatarPicker
                  language={language}
                  avatar={draft.avatar}
                  previewFailed={failedAvatar != null && failedAvatar.kind === draft.avatar?.kind && failedAvatar.blobKey === draft.avatar.blobKey}
                  onChange={(avatar) => updateTop("avatar", avatar)}
                />
              </div>

              <div class="cv-field">
                <label class="cv-label">{messages.field_name}</label>
                <input
                  class="cv-input"
                  type="text"
                  value={draft.sheet.name}
                  onInput={(e) => updateSheet("name", inputValue(e))}
                />
              </div>

              {SHEET_FIELDS.map((field) => {
                const label = messages[`field_${field.key}`];
                return (
                <div class="cv-field" key={field.key}>
                  <label class="cv-label">
                    {label}
                    {changedFields.has(field.key) && <span class="cv-changed-badge">{messages.changed}</span>}
                    <button
                      type="button"
                      class={"cv-field-improve-btn" + (improvingField === field.key ? " loading" : "")}
                      onClick={() => void handleImproveField(field.key)}
                      disabled={improvingField !== null || !draft.sheet.name.trim()}
                      aria-label={fill(messages.improveField, { field: label })}
                      title={fill(messages.improveFieldHint, { field: label })}
                    >
                      <Wand size={13} />
                    </button>
                  </label>
                  <textarea
                    class={"cv-textarea" + (changedFields.has(field.key) ? " is-changed" : "")}
                    rows={field.rows}
                    placeholder={messages[`placeholder_${field.key}`]}
                    value={draft.sheet[field.key]}
                    onInput={(e) => updateSheet(field.key, inputValue(e))}
                  />
                </div>
                );
              })}

              <div class="cv-field-row mistai-surface">
                <div class="cv-field">
                  <label class="cv-label">{t.model}</label>
                  <TwoPaneModelPicker providers={llmConfig.providers} value={draft.llmRef} inheritedValue={loadProviderSettings().tasks.default?.ref ?? llmConfig.defaultModel} recent={loadProviderSettings().recentModels} label={t.model} clearLabel={t.follow} onChange={ref => {
                    updateTop('llmRef', ref);
                    if (ref) { const local = loadProviderSettings(); localSettingsAdapter.set({ ...local, recentModels: [ref, ...local.recentModels.filter(r => r.providerId !== ref.providerId || r.model !== ref.model)].slice(0, 8) }); }
                  }} />
                </div>
                <div class="cv-field">
                  <label class="cv-label">{messages.world}</label>
                  <select
                    class="cv-input"
                    value={draft.worldId ?? ""}
                    onChange={(e) => updateTop("worldId", inputValue(e) || undefined)}
                  >
                    <option value="">{messages.noWorld}</option>
                    {worlds.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name || worldMessages[language].unnamed}
                      </option>
                    ))}
                    {draft.worldId && !worlds.some((w) => w.id === draft.worldId) && (
                      <option value={draft.worldId}>{messages.unknownWorld}</option>
                    )}
                  </select>
                </div>
                <div class="cv-field">
                  <label class="cv-label">{t.voiceName}</label>
                  <ChoicePicker value={draft.voiceName ?? ''} label={t.voiceName} options={buildTtsVoiceOptionValues(voiceOptions, draft.voiceName ?? '').map(value => ({ value, label: value || t.follow }))} onChange={voice => updateTop('voiceName', voice || undefined)} />
                </div>
                <div class="cv-field">
                  <label class="cv-label">{t.voiceModel}</label>
                  <input
                    class="cv-input"
                    type="text"
                    placeholder={t.follow}
                    value={draft.voiceModel ?? ""}
                    onInput={(e) => updateTop("voiceModel", inputValue(e) || undefined)}
                  />
                </div>
              </div>

              <div class="cv-eval-section">
                <div class="cv-eval-head">
                  <div class="cv-panel-title">
                    <Gauge size={18} />
                    <h3>{messages.evaluation}</h3>
                  </div>
                  <button
                    class="cv-btn cv-btn-accent"
                    type="button"
                    onClick={() => void handleEvaluate()}
                    disabled={evalBusy || !draft.sheet.name.trim()}
                  >
                    <Gauge size={16} />
                    {evalBusy ? messages.evaluating : messages.evaluate}
                  </button>
                </div>

                {evalError && <p class="cv-status cv-status-error">{fill(messages.evaluationError, { error: evalError })}</p>}

                {evalRecord ? (
                  <div class="cv-eval-result">
                    <div class="cv-eval-summary">
                      <div class="cv-eval-score">
                        <span class="cv-eval-score-num">{evalRecord.overallScore}</span>
                        <span class="cv-eval-score-max"> / 100</span>
                      </div>
                      <span class="cv-eval-time">
                        {fill(messages.evaluatedAt, { date: new Date(evalRecord.evaluatedAt).toLocaleString(language) })}
                      </span>
                    </div>

                    <div class="cv-eval-fillrate">
                      <span class="cv-eval-fillrate-label">{messages.fillRate}</span>
                      <div class="cv-eval-bar-track">
                        <div class="cv-eval-bar-fill" style={{ width: `${evalRecord.fillRate}%` }} />
                      </div>
                      <span class="cv-eval-fillrate-value">{evalRecord.fillRate}%</span>
                    </div>

                    <ul class="cv-eval-axes">
                      {CHARACTER_AXES.map((axis) => {
                        const score = evalRecord.scores[axis.key] ?? 0;
                        return (
                          <li key={axis.key} class="cv-eval-axis-row" title={axes[`${axis.key}_rubric`]}>
                            <span class="cv-eval-axis-label">{axes[axis.key]}</span>
                            <div class="cv-eval-bar-track cv-eval-bar-track-axis">
                              <div class="cv-eval-bar-fill" style={{ width: `${(score / 5) * 100}%` }} />
                            </div>
                            <span class="cv-eval-axis-score">{score > 0 ? `${score}/5` : "—"}</span>
                          </li>
                        );
                      })}
                    </ul>

                    {evalRecord.suggestions.length > 0 && (
                      <div class="cv-eval-suggestions">
                        <div class="cv-eval-suggestions-title">
                          <Lightbulb size={14} />
                          {messages.suggestions}
                        </div>
                        <ul>
                          {evalRecord.suggestions.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {evalRecord.notes && <p class="cv-eval-notes">{evalRecord.notes}</p>}
                  </div>
                ) : (
                  !evalBusy && (
                    <div class="cv-empty-state cv-empty-state-inline">
                      <Gauge size={20} />
                      <p class="cv-empty">{messages.noEvaluation}</p>
                    </div>
                  )
                )}
              </div>
            </section>

            <section class="cv-panel cv-interview">
              <header class="cv-panel-head">
                <div class="cv-panel-title">
                  <Sparkles size={18} />
                  <h2>{messages.interview}</h2>
                </div>
              </header>
              <p class="cv-interview-hint">
                {messages.interviewHint}
              </p>

              <div class="cv-chat" ref={scrollRef}>
                {interviewMsgs.length === 0 ? (
                  <div class="cv-chat-empty">
                    <button
                      class="cv-btn cv-btn-accent"
                      type="button"
                      onClick={() => void runInterviewTurn("")}
                      disabled={interviewing}
                    >
                      <MessageCircle size={16} />
                      {messages.startInterview}
                    </button>
                  </div>
                ) : (
                  interviewMsgs.map((m, i) => (
                    <div key={i} class={"cv-bubble cv-bubble-" + m.role}>
                      {m.content ? (
                        <MarkdownText text={m.content} />
                      ) : interviewing && i === interviewMsgs.length - 1 ? (
                        "…"
                      ) : (
                        ""
                      )}
                    </div>
                  ))
                )}
              </div>

              {interviewChoices && interviewChoices.length > 0 && !interviewing && (
                <div class="cv-choice-row">
                  {interviewChoices.map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      class="cv-choice-btn"
                      onClick={() => handleChoiceSelect(choice)}
                    >
                      {choice}
                    </button>
                  ))}
                  <button type="button" class="cv-choice-btn cv-choice-btn-other" onClick={handleChoiceOther}>
                    {messages.otherChoice}
                  </button>
                </div>
              )}

              <div class="cv-chat-input">
                <textarea
                  ref={interviewInputRef}
                  class="cv-textarea"
                  rows={2}
                  placeholder={messages.answerPlaceholder}
                  value={interviewInput}
                  disabled={interviewing}
                  onInput={(e) => setInterviewInput(inputValue(e))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleInterviewSend();
                    }
                  }}
                />
                <button
                  class="cv-btn cv-btn-accent"
                  type="button"
                  onClick={handleInterviewSend}
                  disabled={interviewing || !interviewInput.trim()}
                >
                  <Send size={16} />
                  {messages.send}
                </button>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

/** Deep-ish clone so edits to the draft never mutate the stored object. */
function structuredCloneCharacter(character: Character): Character {
  return { ...character, sheet: { ...character.sheet }, avatar: character.avatar ? { ...character.avatar } : null };
}

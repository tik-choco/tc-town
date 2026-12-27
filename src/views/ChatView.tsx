import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { VNode } from "preact";
import { emptyLlmConfig, loadLlmConfig, resolveModel } from "@tik-choco/mistai/llm-config";
import {
  MessageSquarePlus,
  Trash2,
  Users,
  Play,
  Square,
  SendHorizontal,
  Pencil,
  Check,
  X,
  GraduationCap,
  ClipboardCheck,
} from "lucide-preact";
import type { Character, ChatMessage } from "../types";
import { CharacterAvatar } from "../components/CharacterAvatar";
import { aiMessages } from "../i18n/ai";
import chatMessages from "../i18n/chat.json";
import axisMessages from "../i18n/evaluationAxes.json";
import firstRunMessages from "../i18n/firstRun.json";
import { loadAppSettings, type Language } from "../lib/appSettings";
import { listCharacters, subscribeCharacters } from "../lib/characterStorage";
import { loadProviderSettings } from "../lib/llmSettings";
import { requestNavigate } from "../lib/navigation";
import { growFromConversation } from "../lib/growth";
import { fingerprint, TRANSCRIPT_EVENT_KEY } from '../lib/vault/changeTracker';
import {
  ConversationEngine,
  DEFAULT_SESSION_TITLE,
  UNTITLED_SESSION_TITLE,
  USER_SPEAKER_ID,
  listSessions,
  getSession,
  createSession,
  deleteSession,
  renameSession,
  type ConversationSessionMeta,
  type EngineState,
  type TranscriptEntry,
} from "../lib/conversation";
import {
  evaluateSession,
  listEvaluations,
  CONVERSATION_AXES,
  type EvaluationRecord,
} from "../lib/evaluation";
import "../styles/chat.css";
import "../styles/evaluation.css";

// --- pending character preselection ----------------------------------------
// PlazaStage's actor popover ("会話する" on my own characters) and CatalogView's
// import-success CTA want to land here with a specific character already in
// the conversation, without threading a prop through app.tsx's view-switch
// plumbing (app.tsx/lib/navigation.ts are off-limits — see requestNavigate).
// Same one-shot module-level handoff pattern as CatalogView's
// setPendingCatalogShareCid: the caller sets this right before requestNavigate,
// and ChatView consumes it exactly once on mount below.
let pendingChatCharacterId: string | null = null;

export function setPendingChatCharacterId(id: string | null): void {
  pendingChatCharacterId = id;
}

// Same one-shot handoff, but for reopening an existing session (the
// Characters view's "continue conversation" entry). Read once, as the initial
// selection, so the requested session loads first instead of whichever
// session happens to be most recent.
let pendingChatSessionId: string | null = null;

export function setPendingChatSessionId(id: string | null): void {
  pendingChatSessionId = id;
}

function takeInitialSessionId(sessions: ConversationSessionMeta[]): string | null {
  const requested = pendingChatSessionId;
  pendingChatSessionId = null;
  if (requested && sessions.some((s) => s.id === requested)) return requested;
  return sessions[0]?.id ?? null;
}

// Deterministic accent color per speaker so each character reads consistently
// across the transcript. The user gets the brand accent.
const SPEAKER_HUES = [212, 152, 22, 280, 340, 48, 190, 110];

/** Fills `{name}` placeholders. Values are inserted as-is, so "$" or braces in them are safe. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
}

// Automatic titles are stored in Japanese. Translate them only for display so
// the saved conversation data stays the same in every language.
export function sessionTitle(title: string, language: Language): string {
  if (title === DEFAULT_SESSION_TITLE) return chatMessages[language].newConversation;
  if (title === UNTITLED_SESSION_TITLE) return chatMessages[language].untitled;
  return title;
}

function speakerColor(speakerId: string): string {
  if (speakerId === USER_SPEAKER_ID) return "var(--accent)";
  let hash = 0;
  for (let i = 0; i < speakerId.length; i++) hash = (hash * 31 + speakerId.charCodeAt(i)) | 0;
  const hue = SPEAKER_HUES[Math.abs(hash) % SPEAKER_HUES.length];
  return `hsl(${hue} 60% 45%)`;
}

export function ChatView() {
  const { language } = loadAppSettings();
  const messages = aiMessages(language);
  const text = chatMessages[language];
  const [sessions, setSessions] = useState<ConversationSessionMeta[]>(() => listSessions());
  const [activeId, setActiveId] = useState<string | null>(() => takeInitialSessionId(listSessions()));
  const [characters, setCharacters] = useState<Character[]>(() => listCharacters());

  const refreshSessions = () => setSessions(listSessions());

  // One engine per active session, (re)loaded asynchronously (the transcript
  // now lives in mistlib's OPFS-backed KV, not localStorage — see
  // lib/conversation.ts) whenever the selection changes.
  const [engine, setEngine] = useState<ConversationEngine | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionRevision, setSessionRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let request = 0;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== 'tc-town:conversations' && event.key !== TRANSCRIPT_EVENT_KEY) return;
      const next = listSessions();
      setSessions(next);
      setActiveId((current) => next.some((session) => session.id === current) ? current : next[0]?.id ?? null);
      if (!activeId || !engine || !next.some((session) => session.id === activeId)) return;
      const currentRequest = ++request;
      const before = fingerprint(engine.getState().session);
      void getSession(activeId).then((session) => {
        // Ignore stale reads and keep a running reply when another session changed.
        if (cancelled || currentRequest !== request || before !== fingerprint(engine.getState().session)) return;
        if (session && fingerprint(session) !== before) setSessionRevision((revision) => revision + 1);
      }).catch(() => {});
    };
    window.addEventListener('storage', onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener('storage', onStorage);
    };
  }, [activeId, engine]);

  useEffect(() => {
    if (!activeId) {
      setEngine(null);
      setSessionLoading(false);
      return;
    }
    let cancelled = false;
    setSessionLoading(true);
    void (async () => {
      const session = await getSession(activeId);
      if (cancelled) return;
      setSessionLoading(false);
      setEngine(session ? new ConversationEngine(session) : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, sessionRevision]);

  const [state, setState] = useState<EngineState | null>(() => engine?.getState() ?? null);

  useEffect(() => {
    if (!engine) {
      setState(null);
      return;
    }
    setState(engine.getState());
    const unsub = engine.subscribe(setState);
    return () => {
      unsub();
      engine.dispose();
    };
  }, [engine]);

  // Keep the sidebar in sync whenever the transcript/title changes.
  useEffect(() => {
    if (state) refreshSessions();
  }, [state?.session.updatedAt, state?.session.title]);

  // Keep participant avatars/names in sync with edits from the Characters view
  // (including sheet updates from "この会話から学習").
  useEffect(() => {
    const refresh = () => setCharacters(listCharacters());
    const unsubscribe = subscribeCharacters(refresh);
    refresh();
    return unsubscribe;
  }, []);

  const handleNewSession = () => {
    const session = createSession();
    refreshSessions();
    setActiveId(session.id);
  };

  // Consume a pending character preselection (set by PlazaStage/CatalogView
  // right before requestNavigate('chat')) exactly once: start a fresh
  // session with that character already seated, rather than dumping the user
  // into whatever session happened to be first. Ignored if the character was
  // removed between the click and this mount.
  useEffect(() => {
    if (!pendingChatCharacterId) return;
    const characterId = pendingChatCharacterId;
    pendingChatCharacterId = null;
    if (!listCharacters().some((c) => c.id === characterId)) return;
    const session = createSession(undefined, [characterId]);
    refreshSessions();
    setActiveId(session.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDeleteSession = (id: string) => {
    deleteSession(id);
    const remaining = listSessions();
    setSessions(remaining);
    if (activeId === id) setActiveId(remaining[0]?.id ?? null);
  };

  const config = loadLlmConfig() ?? emptyLlmConfig();
  const defaultRef = loadProviderSettings().tasks.default?.ref;
  const needsCharacter = characters.length === 0;
  const participantIds = state?.session.participantIds;
  const needsModel = !characters.some((character) =>
    (!participantIds?.length || participantIds.includes(character.id)) &&
    resolveModel(config, character.llmRef ?? defaultRef),
  );
  const guidance = needsCharacter || needsModel ? (
    <>
      <span>{needsCharacter ? messages.chatNeedsCharacter : messages.noModel}</span>
      <button
        type="button"
        class="tc-chat-btn tc-chat-btn-accent"
        onClick={() => {
          if (needsCharacter) {
            requestNavigate("characters", { focusCharacterName: true });
          } else {
            setPendingChatSessionId(activeId);
            requestNavigate("settings");
          }
        }}
      >
        {needsCharacter ? firstRunMessages[language].createCharacter : messages.settings}
      </button>
    </>
  ) : null;

  return (
    <div class="tc-chat">
      <aside class="tc-chat-sidebar">
        <div class="tc-chat-sidebar-head">
          <span>{text.title}</span>
          <button class="tc-chat-icon-btn" title={text.newConversation} onClick={handleNewSession}>
            <MessageSquarePlus size={18} />
          </button>
        </div>
        <ul class="tc-chat-session-list">
          {sessions.length === 0 && <li class="tc-chat-empty">{text.empty}</li>}
          {sessions.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              language={language}
              active={s.id === activeId}
              onSelect={() => setActiveId(s.id)}
              onDelete={() => handleDeleteSession(s.id)}
              onRename={(title) => {
                renameSession(s.id, title);
                refreshSessions();
              }}
            />
          ))}
        </ul>
      </aside>

      {engine && state ? (
        <ChatRoom
          engine={engine}
          language={language}
          state={state}
          characters={characters}
          guidance={guidance}
          onParticipantsChanged={refreshSessions}
        />
      ) : sessionLoading ? (
        <div class="tc-chat-placeholder">
          <p>{text.loading}</p>
        </div>
      ) : guidance ? (
        <div class="tc-chat-placeholder">{guidance}</div>
      ) : (
        <div class="tc-chat-placeholder">
          <p>{text.selectPrompt}</p>
          <button class="tc-chat-btn tc-chat-btn-accent" onClick={handleNewSession}>
            <MessageSquarePlus size={16} /> {text.newConversation}
          </button>
        </div>
      )}
    </div>
  );
}

function SessionRow(props: {
  session: ConversationSessionMeta;
  language: Language;
  active: boolean;
  onSelect: () => void;
  onDelete: () => void;
  onRename: (title: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const text = chatMessages[props.language];
  const title = sessionTitle(props.session.title, props.language);
  const [draft, setDraft] = useState(title);

  // Saving an untouched automatic title must not store its translation.
  const save = () => {
    props.onRename(draft === title ? props.session.title : draft);
    setEditing(false);
  };

  if (editing) {
    return (
      <li class="tc-chat-session-row editing">
        <input
          class="tc-chat-input"
          aria-label={text.conversationName}
          value={draft}
          autoFocus
          onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              save();
            } else if (e.key === "Escape") {
              setDraft(title);
              setEditing(false);
            }
          }}
        />
        <button
          class="tc-chat-icon-btn"
          title={text.save}
          onClick={save}
        >
          <Check size={15} />
        </button>
        <button
          class="tc-chat-icon-btn"
          title={text.cancel}
          onClick={() => {
            setDraft(title);
            setEditing(false);
          }}
        >
          <X size={15} />
        </button>
      </li>
    );
  }

  return (
    <li class={`tc-chat-session-row${props.active ? " active" : ""}`}>
      <button class="tc-chat-session-main" onClick={props.onSelect}>
        <span class="tc-chat-session-title">{title}</span>
        <span class="tc-chat-session-meta">{fill(text.participantCount, { count: props.session.participantIds.length })}</span>
      </button>
      <button
        class="tc-chat-icon-btn"
        title={text.rename}
        onClick={() => {
          setDraft(title);
          setEditing(true);
        }}
      >
        <Pencil size={14} />
      </button>
      <button class="tc-chat-icon-btn danger" title={text.delete} onClick={props.onDelete}>
        <Trash2 size={14} />
      </button>
    </li>
  );
}

function ChatRoom(props: {
  engine: ConversationEngine;
  language: Language;
  state: EngineState;
  characters: Character[];
  guidance: VNode | null;
  onParticipantsChanged: () => void;
}) {
  const { engine, language, state, characters } = props;
  const text = chatMessages[language];
  const [input, setInput] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [learnOpen, setLearnOpen] = useState(false);
  const [learnBusy, setLearnBusy] = useState(false);
  const [learnNote, setLearnNote] = useState<string | null>(null);
  const [evalOpen, setEvalOpen] = useState(false);
  const [evalBusy, setEvalBusy] = useState(false);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [evalHistory, setEvalHistory] = useState<EvaluationRecord[]>(() =>
    listEvaluations(props.state.session.id),
  );

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'tc-town:evaluations') setEvalHistory(listEvaluations(props.state.session.id));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [props.state.session.id]);
  const [selectedEvalId, setSelectedEvalId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const charById = useMemo(() => {
    const m = new Map<string, Character>();
    for (const c of characters) m.set(c.id, c);
    return m;
  }, [characters]);

  const participants = state.session.participantIds
    .map((id) => charById.get(id))
    .filter((c): c is Character => c !== undefined);

  // Auto-scroll to the newest line / streaming updates.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.session.transcript.length, state.streaming?.text]);

  // Evaluation state is per-session — reset the panel and reload history
  // whenever the active session changes.
  useEffect(() => {
    setEvalOpen(false);
    setEvalBusy(false);
    setEvalError(null);
    setEvalHistory(listEvaluations(state.session.id));
    setSelectedEvalId(null);
  }, [state.session.id]);

  // listEvaluations() returns newest-first, so the head of the list is the
  // latest evaluation unless the user picked an older one from the history.
  const selectedEvaluation = useMemo(() => {
    if (evalHistory.length === 0) return null;
    if (selectedEvalId) return evalHistory.find((e) => e.id === selectedEvalId) ?? evalHistory[0];
    return evalHistory[0];
  }, [evalHistory, selectedEvalId]);

  const handleEvaluate = async () => {
    setEvalError(null);
    setEvalBusy(true);
    try {
      const record = await evaluateSession(state.session, charById);
      setEvalHistory((prev) => [record, ...prev]);
      setSelectedEvalId(record.id);
    } catch (err) {
      setEvalError(err instanceof Error ? err.message : String(err));
    } finally {
      setEvalBusy(false);
    }
  };

  const canSend = input.trim().length > 0 && participants.length > 0 && !state.busy;

  const handleSend = () => {
    if (!canSend) return;
    const message = input;
    setInput("");
    // Every participant responds in turn order.
    void engine.sendUserMessage(message, state.session.participantIds);
  };

  const toggleParticipant = (id: string) => {
    const ids = state.session.participantIds.includes(id)
      ? state.session.participantIds.filter((x) => x !== id)
      : [...state.session.participantIds, id];
    engine.setParticipants(ids);
    props.onParticipantsChanged();
  };

  // Learn from this conversation: run the growth pass over recent transcript
  // for one participant. The character's own lines become `assistant` turns and
  // everyone else's (prefixed with their name) become `user` turns.
  const handleLearn = async (character: Character) => {
    setLearnOpen(false);
    setLearnBusy(true);
    setLearnNote(null);
    const recent = state.session.transcript.slice(-40).map<ChatMessage>((entry) => {
      if (entry.speakerId === character.id) {
        return { role: "assistant", content: entry.text };
      }
      const name =
        entry.speakerId === USER_SPEAKER_ID
          ? "ユーザー"
          : charById.get(entry.speakerId)?.sheet.name ?? "誰か";
      return { role: "user", content: `${name}: ${entry.text}` };
    });
    try {
      const { changed } = await growFromConversation(character, recent);
      if (changed.length === 0) {
        setLearnNote(fill(text.learnNothing, { name: character.sheet.name }));
      } else {
        const fields = changed.map((k) => text[`field_${k}`]).join(text.fieldSeparator);
        setLearnNote(fill(text.learnUpdated, { name: character.sheet.name, fields }));
      }
    } catch (err) {
      setLearnNote(fill(text.learnError, { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLearnBusy(false);
    }
  };

  return (
    <section class="tc-chat-room">
      <header class="tc-chat-room-head">
        <div class="tc-chat-participants" onClick={() => setPickerOpen((v) => !v)} role="button">
          <Users size={16} />
          {participants.length === 0 ? (
            <span class="tc-chat-muted">{text.noneSelected}</span>
          ) : (
            participants.map((c) => (
              <span key={c.id} class="tc-chat-chip" style={{ borderColor: speakerColor(c.id) }}>
                {c.sheet.name}
              </span>
            ))
          )}
        </div>

        <div class="tc-chat-room-actions">
          {state.autoRunning ? (
            <span class="tc-chat-turncap" title={text.turnsLeftHint}>
              {fill(text.turnsLeft, { left: state.autoTurnsRemaining, max: state.maxAutoTurns })}
            </span>
          ) : null}
          <button
            class="tc-chat-btn"
            disabled={
              participants.length === 0 ||
              state.session.transcript.length === 0 ||
              learnBusy ||
              state.busy
            }
            title={
              participants.length === 0
                ? text.selectCharacter
                : text.learnHint
            }
            onClick={() => setLearnOpen((v) => !v)}
          >
            {learnBusy ? <span class="spinner" /> : <GraduationCap size={15} />}
            {text.learn}
          </button>
          <button
            class="tc-chat-btn"
            disabled={state.session.transcript.length === 0 || state.busy}
            title={text.evaluateHint}
            onClick={() => setEvalOpen((v) => !v)}
          >
            <ClipboardCheck size={15} />
            {text.evaluate}
          </button>
          <button
            class={`tc-chat-btn${state.autoRunning ? " tc-chat-btn-danger" : " tc-chat-btn-accent"}`}
            disabled={participants.length < 2}
            title={participants.length < 2 ? text.autoNeedsTwo : text.auto}
            onClick={() => (state.autoRunning ? engine.stopAuto() : void engine.startAuto())}
          >
            {state.autoRunning ? <Square size={15} /> : <Play size={15} />}
            {text.auto}
          </button>
        </div>
      </header>

      {learnOpen && participants.length > 0 && (
        <div class="tc-chat-picker">
          <div class="tc-chat-picker-head">{text.learnPick}</div>
          <div class="tc-chat-picker-grid">
            {participants.map((c) => (
              <button
                key={c.id}
                class="tc-chat-picker-item"
                disabled={learnBusy}
                onClick={() => void handleLearn(c)}
              >
                <CharacterAvatar decorative character={c} size={36} />
                <span>{c.sheet.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {learnNote && (
        <div class="tc-chat-note">
          <span>{learnNote}</span>
          <button class="tc-chat-icon-btn" title={text.close} onClick={() => setLearnNote(null)}>
            <X size={14} />
          </button>
        </div>
      )}

      {evalOpen && (
        <div class="tc-eval-panel">
          <div class="tc-eval-panel-head">
            <span class="tc-eval-panel-title">{text.evaluationTitle}</span>
            <button
              class="tc-chat-btn tc-chat-btn-accent"
              disabled={evalBusy || state.session.transcript.length === 0}
              onClick={() => void handleEvaluate()}
            >
              {evalBusy ? <span class="spinner" /> : <ClipboardCheck size={14} />}
              {evalBusy ? text.evaluating : text.runEvaluation}
            </button>
          </div>

          {evalHistory.length > 1 && (
            <div class="tc-eval-history">
              <label class="tc-eval-history-label" for="tc-eval-history-select">
                {text.history}
              </label>
              <select
                id="tc-eval-history-select"
                class="tc-eval-history-select"
                value={selectedEvaluation?.id ?? ""}
                onChange={(e) => setSelectedEvalId((e.target as HTMLSelectElement).value)}
              >
                {evalHistory.map((rec) => (
                  <option key={rec.id} value={rec.id}>
                    {new Date(rec.evaluatedAt).toLocaleString(language)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {evalError && <div class="tc-eval-error">{fill(text.evaluationError, { error: evalError })}</div>}

          {selectedEvaluation ? (
            <EvaluationResult record={selectedEvaluation} language={language} />
          ) : (
            !evalBusy &&
            !evalError && (
              <div class="tc-eval-empty">
                {text.noEvaluation}
              </div>
            )
          )}
        </div>
      )}

      {pickerOpen && (
        <div class="tc-chat-picker">
          <div class="tc-chat-picker-head">{text.participants}</div>
          {characters.length === 0 && <div class="tc-chat-empty">{text.noCharacters}</div>}
          <div class="tc-chat-picker-grid">
            {characters.map((c) => {
              const selected = state.session.participantIds.includes(c.id);
              return (
                <button
                  key={c.id}
                  class={`tc-chat-picker-item${selected ? " selected" : ""}`}
                  onClick={() => toggleParticipant(c.id)}
                >
                  <CharacterAvatar decorative character={c} size={36} />
                  <span>{c.sheet.name}</span>
                  {selected && <Check size={14} class="tc-chat-picker-check" />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div class="tc-chat-transcript" ref={scrollRef}>
        {state.session.transcript.length === 0 && !state.streaming && !props.guidance && (
          <div class="tc-chat-empty-transcript">
            {text.startHint}
          </div>
        )}
        {state.session.transcript.map((entry) => (
          <MessageBubble key={entry.id} entry={entry} charById={charById} language={language} />
        ))}
        {state.streaming && (
          <StreamingBubble
            speakerId={state.streaming.speakerId}
            text={state.streaming.text}
            charById={charById}
          />
        )}
      </div>

      {props.guidance && <div class="tc-chat-note">{props.guidance}</div>}
      {state.error && <div class="tc-chat-error">{state.error}</div>}

      <div class="tc-chat-composer">
        <textarea
          class="tc-chat-textarea"
          placeholder={text.inputPlaceholder}
          value={input}
          rows={1}
          onInput={(e) => setInput((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSend();
            }
          }}
        />
        <button
          class="tc-chat-btn tc-chat-btn-accent tc-chat-send"
          disabled={!canSend}
          onClick={handleSend}
          title={text.send}
        >
          <SendHorizontal size={16} />
        </button>
      </div>
    </section>
  );
}

function MessageBubble(props: { entry: TranscriptEntry; charById: Map<string, Character>; language: Language }) {
  const { entry, charById } = props;
  const text = chatMessages[props.language];
  const isUser = entry.speakerId === USER_SPEAKER_ID;
  const character = charById.get(entry.speakerId);
  const name = isUser ? text.user : character?.sheet.name ?? text.unknown;
  const color = speakerColor(entry.speakerId);

  return (
    <div class={`tc-chat-msg${isUser ? " user" : ""}`}>
      {!isUser && character && (
        <div class="tc-chat-msg-avatar">
          <CharacterAvatar decorative character={character} size={40} />
        </div>
      )}
      <div class="tc-chat-msg-body">
        <span class="tc-chat-msg-name" style={{ color }}>
          {name}
        </span>
        <div class="tc-chat-msg-text">{entry.text}</div>
      </div>
    </div>
  );
}

function StreamingBubble(props: {
  speakerId: string;
  text: string;
  charById: Map<string, Character>;
}) {
  const character = props.charById.get(props.speakerId);
  const name = character?.sheet.name ?? "…";
  const color = speakerColor(props.speakerId);

  return (
    <div class="tc-chat-msg">
      {character && (
        <div class="tc-chat-msg-avatar">
          <CharacterAvatar decorative character={character} size={40} speaking />
        </div>
      )}
      <div class="tc-chat-msg-body">
        <span class="tc-chat-msg-name" style={{ color }}>
          {name}
        </span>
        <div class="tc-chat-msg-text">
          {props.text}
          <span class="tc-chat-cursor" />
        </div>
      </div>
    </div>
  );
}

// Renders one evaluation record: per-axis dot meters, notes, and latency.
// Scores of 0 mean the judge couldn't parse a rating for that axis, shown as "—".
function EvaluationResult(props: { record: EvaluationRecord; language: Language }) {
  const { record, language } = props;
  const text = chatMessages[language];
  const axes: Record<string, string> = axisMessages[language];

  const validScores = CONVERSATION_AXES.map((axis) => record.scores[axis.key] ?? 0).filter(
    (score) => score > 0,
  );
  const average =
    validScores.length > 0
      ? validScores.reduce((sum, score) => sum + score, 0) / validScores.length
      : null;

  return (
    <div class="tc-eval-result">
      <div class="tc-eval-summary">
        <span class="tc-eval-average">{fill(text.averageScore, { score: average !== null ? average.toFixed(1) : "—" })}</span>
        <span class="tc-eval-time">{new Date(record.evaluatedAt).toLocaleString(language)}</span>
      </div>

      <ul class="tc-eval-axes">
        {CONVERSATION_AXES.map((axis) => {
          const score = record.scores[axis.key] ?? 0;
          return (
            <li key={axis.key} class="tc-eval-axis-row" title={axes[`${axis.key}_rubric`]}>
              <span class="tc-eval-axis-label">{axes[axis.key]}</span>
              <span class="tc-eval-dots">
                {[1, 2, 3, 4, 5].map((n) => (
                  <span key={n} class={`tc-eval-dot${score >= n ? " filled" : ""}`} />
                ))}
              </span>
              <span class="tc-eval-axis-score">{score > 0 ? `${score}/5` : "—"}</span>
            </li>
          );
        })}
      </ul>

      {record.notes && <div class="tc-eval-notes">{record.notes}</div>}

      {record.averageLatencySeconds !== null && (
        <div class="tc-eval-latency">
          {fill(text.averageLatency, { seconds: record.averageLatencySeconds.toFixed(1) })}
        </div>
      )}
    </div>
  );
}

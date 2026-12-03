import { aiMessages } from '../i18n/ai';
import { loadAppSettings } from '../lib/appSettings';
import { useEffect, useRef, useState } from "preact/hooks";
import { Loader2, Mic, MicOff, PhoneCall, PhoneOff } from "lucide-preact";
import type { ChatMessage, Character } from "../types";
import { listCharacters, subscribeCharacters, toPersonaPrompt } from "../lib/characterStorage";
import { loadProviderSettings } from "../lib/llmSettings";
import { emptyLlmConfig, loadLlmConfig, resolveVoice } from '@tik-choco/mistai/llm-config';
import { requestChatCompletion } from "../lib/llm";
import { maybeClassifyEmotion } from "../lib/emotionClassifier";
import { requestNavigate } from "../lib/navigation";
import { getWorld } from "../lib/worlds";
import {
  createMicSession,
  guessFileName,
  MIN_VOICED_MS,
  speak,
  transcribeAudio,
  type MicSession,
  type SpeechHandle,
  type UtteranceHandle,
} from "../lib/voice";
import { CharacterAvatar } from "../components/CharacterAvatar";
import "../styles/voice.css";

// Voice replies are read aloud, so append a spoken-style hint to the shared
// persona prompt (the canonical toPersonaPrompt lives in characterStorage).
function voicePersonaPrompt(character: Character): string {
  const world = getWorld(character.worldId);
  return `${toPersonaPrompt(character.sheet, world)}\n\n返答は音声で読み上げられるため、短く自然な話し言葉で答えてください。`;
}

type CallStatus = "idle" | "listening" | "thinking" | "speaking";

const STATUS_LABEL: Record<CallStatus, string> = {
  idle: "通話を開始できます",
  listening: "聞き取り中…",
  thinking: "考え中…",
  speaking: "話し中…",
};

interface TranscriptLine {
  id: number;
  role: "user" | "assistant";
  text: string;
}

/** Minimum recorded size to bother transcribing — filters out near-silent blips. */
const MIN_RECORDING_BYTES = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadVoiceTargets() {
  const config = loadLlmConfig() ?? emptyLlmConfig();
  return { ttsTarget: resolveVoice(config, "tts"), sttTarget: resolveVoice(config, "stt") };
}

type MicIssue = "denied" | "unavailable";

/** Map a getUserMedia failure to a guided state, or null for unexpected errors. */
function classifyMicError(err: unknown): MicIssue | null {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "NotReadableError" || name === "DevicesNotFoundError") return "unavailable";
  return null;
}

function hasVoiceSetup(): boolean {
  const { ttsTarget, sttTarget } = loadVoiceTargets();
  return Boolean(ttsTarget && sttTarget);
}

export function VoiceView() {
  const [characters, setCharacters] = useState<Character[]>(() => listCharacters());
  const [selectedId, setSelectedId] = useState<string | null>(characters[0]?.id ?? null);

  // Reflect edits/creations/deletions made in the Characters view (same tab or
  // another) so the picker stays current.
  useEffect(() => {
    const refresh = () => setCharacters(listCharacters());
    const unsubscribe = subscribeCharacters(refresh);
    refresh();
    return unsubscribe;
  }, []);
  const [callActive, setCallActive] = useState(false);
  const [status, setStatus] = useState<CallStatus>("idle");
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [micIssue, setMicIssue] = useState<MicIssue | null>(null);

  const activeRef = useRef(false);
  const mutedRef = useRef(false);
  const sessionRef = useRef<MicSession | null>(null);
  const recordingRef = useRef<UtteranceHandle | null>(null);
  const speechRef = useRef<SpeechHandle | null>(null);
  const nextLineId = useRef(0);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const character = characters.find((c) => c.id === selectedId) ?? null;

  // Keep the selection valid as the character list changes underneath us
  // (e.g. the selected character was deleted from another tab): fall back to
  // the first character instead of leaving the start button dead.
  useEffect(() => {
    if (!characters.some((c) => c.id === selectedId)) {
      setSelectedId(characters[0]?.id ?? null);
    }
  }, [characters, selectedId]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  // Tear down any open mic stream / in-flight playback if the view unmounts
  // mid-call, so nothing leaks.
  useEffect(
    () => () => {
      activeRef.current = false;
      recordingRef.current?.cancel();
      speechRef.current?.stop();
      sessionRef.current?.close();
      sessionRef.current = null;
    },
    [],
  );

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ block: "end" });
  }, [transcript]);

  function appendLine(role: "user" | "assistant", text: string) {
    const id = nextLineId.current++;
    setTranscript((prev) => [...prev, { id, role, text }]);
  }

  async function runCallLoop(character: Character) {
    const { ttsTarget, sttTarget } = loadVoiceTargets();
    if (!ttsTarget || !sttTarget) {
      setErrorMessage(
        aiMessages(loadAppSettings().language).voiceSetup,
      );
      activeRef.current = false;
      setCallActive(false);
      setStatus("idle");
      return;
    }

    const settings = loadProviderSettings();
    const history: ChatMessage[] = [{ role: "system", content: voicePersonaPrompt(character) }];

    let session: MicSession;
    try {
      session = await createMicSession(settings.micDeviceId);
    } catch (err) {
      const issue = classifyMicError(err);
      if (issue) setMicIssue(issue);
      else setErrorMessage(err instanceof Error ? err.message : "マイクを利用できませんでした。");
      activeRef.current = false;
      setCallActive(false);
      setStatus("idle");
      return;
    }
    sessionRef.current = session;

    try {
      // Carries a barge-in recording started during TTS playback into the
      // next listening phase, so the user's interrupting words aren't lost.
      let pending: UtteranceHandle | null = null;

      while (activeRef.current) {
        // Pause listening while muted, without tearing down the call. Any
        // recording in flight was cancelled by toggleMute, so `pending` (if
        // set) will reject below and we'll loop back into this wait.
        while (activeRef.current && mutedRef.current) {
          await sleep(150);
        }
        if (!activeRef.current) break;

        setStatus("listening");
        setErrorMessage(null);
        const rec =
          pending ?? session.recordUtterance({ rmsThreshold: settings.micThreshold, silenceDurationSec: settings.sttSilenceDuration });
        pending = null;
        recordingRef.current = rec;

        let utterance: { blob: Blob; voicedMs: number };
        try {
          utterance = await rec.result;
        } catch {
          recordingRef.current = null;
          if (!activeRef.current) break;
          continue; // cancelled (e.g. muted mid-listen) — loop back and re-check state
        }
        recordingRef.current = null;
        if (!activeRef.current) break;
        if (utterance.voicedMs < MIN_VOICED_MS || utterance.blob.size < MIN_RECORDING_BYTES) continue; // noise, keep listening

        setStatus("thinking");
        let text: string;
        try {
          text = await transcribeAudio(sttTarget, utterance.blob, guessFileName(utterance.blob));
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : "音声認識に失敗しました。");
          continue;
        }
        if (!activeRef.current) break;
        if (!text.trim()) continue;

        appendLine("user", text);
        history.push({ role: "user", content: text });

        let reply: string;
        try {
          reply = await requestChatCompletion(character.llmRef, history, { task: "voice", reasoningEffort: character.reasoningEffort });
        } catch (err) {
          setErrorMessage(err instanceof Error ? err.message : "応答の生成に失敗しました。");
          continue;
        }
        if (!activeRef.current) break;

        history.push({ role: "assistant", content: reply });
        appendLine("assistant", reply);
        // Fire-and-forget: classify the reply's emotion for the VRM face as
        // soon as the text is settled, without waiting for TTS to finish.
        maybeClassifyEmotion(character.id, reply, character.llmRef);

        setStatus("speaking");
        setSpeaking(true);
        const handle = speak({ ...ttsTarget, model: character.voiceModel || ttsTarget.model }, reply, character.voiceName, loadAppSettings().language);
        speechRef.current = handle;
        let bargedIn = false;
        if (settings.bargeInEnabled && !mutedRef.current) {
          // Barge-in: listen while the character talks; sustained user voice
          // stops playback immediately, and the recording carries into the
          // next loop iteration via `pending` so nothing the user said is lost.
          pending = session.recordUtterance({
            rmsThreshold: settings.micThreshold,
            silenceDurationSec: settings.sttSilenceDuration,
            deferRecordUntilSpeech: true,
            onSpeechStart: () => {
              bargedIn = true;
              handle.stop();
            },
          });
          recordingRef.current = pending;
          // `pending` isn't awaited until the next iteration (or ever, if the
          // call ends first) — mark an early cancel()'s rejection as handled
          // so it doesn't surface as an unhandled promise rejection. The
          // `await rec.result` in the next iteration still sees the rejection.
          pending.result.catch(() => {});
        }
        await handle.done;
        speechRef.current = null;
        setSpeaking(false);
        if (pending && !bargedIn) {
          // Playback finished without an interruption: drop the deferred
          // recording (its recorder never started, so it would clip the next
          // utterance's onset) and let the next iteration open a normal
          // record-from-the-start one instead.
          pending.cancel();
          pending = null;
          recordingRef.current = null;
        }
      }
    } finally {
      session.close();
      sessionRef.current = null;
    }

    setStatus("idle");
  }

  function startCall() {
    if (!character || callActive) return;
    setTranscript([]);
    setErrorMessage(null);
    setMicIssue(null);
    setMuted(false);
    setCallActive(true);
    activeRef.current = true;
    void runCallLoop(character);
  }

  function endCall() {
    activeRef.current = false;
    recordingRef.current?.cancel();
    recordingRef.current = null;
    speechRef.current?.stop();
    speechRef.current = null;
    sessionRef.current?.close();
    sessionRef.current = null;
    setCallActive(false);
    setSpeaking(false);
    setStatus("idle");
  }

  function toggleMute() {
    setMuted((prev) => {
      const next = !prev;
      if (next) recordingRef.current?.cancel();
      return next;
    });
  }

  if (!character || (!callActive && !hasVoiceSetup())) {
    const messages = aiMessages(loadAppSettings().language);
    return (
      <div class="tc-voice-view">
        <div class="tc-voice-empty">
          <span>{character ? messages.voiceSetup : messages.voiceNoCharacter}</span>
          <button type="button" class="tc-voice-start" onClick={() => requestNavigate("settings")}>
            {messages.settings}
          </button>
        </div>
      </div>
    );
  }

  if (!callActive) {
    const messages = aiMessages(loadAppSettings().language);
    return (
      <div class="tc-voice-view">
        {micIssue && (
          <div class="tc-voice-mic-issue" role="alert">
            <span>{micIssue === "denied" ? messages.voiceMicDenied : messages.voiceMicUnavailable}</span>
            <div class="tc-voice-mic-actions">
              <button type="button" class="tc-voice-start" onClick={() => requestNavigate("settings")}>
                {messages.settings}
              </button>
              <button type="button" class="tc-voice-start" onClick={startCall}>
                {messages.voiceRetry}
              </button>
            </div>
          </div>
        )}
        <div class="tc-voice-picker">
          <h2>通話するキャラクターを選択</h2>
          <div class="tc-voice-picker-list">
            {characters.map((c) => (
              <button
                key={c.id}
                type="button"
                class="tc-voice-picker-item"
                aria-pressed={c.id === selectedId}
                onClick={() => setSelectedId(c.id)}
              >
                <CharacterAvatar decorative character={c} size={64} />
                <span>{c.sheet.name || "無名"}</span>
              </button>
            ))}
          </div>
        </div>
        {errorMessage && <div class="tc-voice-error">{errorMessage}</div>}
        <button type="button" class="tc-voice-start" onClick={startCall} disabled={!character || micIssue !== null}>
          <PhoneCall size={18} />
          通話を開始
        </button>
      </div>
    );
  }

  return (
    <div class="tc-voice-view">
      <div class="tc-voice-call">
        <div class="tc-voice-avatar-wrap">
          {character!.avatar?.kind === "vrm" ? (
            // Full-body stage: the whole figure reads large and the legs
            // dissolve into the transcript panel below (masked in CSS)
            // instead of being cropped at the waist. The stage div owns the
            // (responsive) box; fill lets the avatar canvas track it;
            // interactive enables drag-to-orbit now that there's a full
            // figure worth looking around.
            <div class="tc-voice-avatar-stage">
              <CharacterAvatar decorative character={character!} speaking={speaking} size={200} framing="full" fill interactive />
            </div>
          ) : (
            <CharacterAvatar decorative character={character!} speaking={speaking} size={140} />
          )}
          <div class="tc-voice-name">{character!.sheet.name || "無名"}</div>
          <div class="tc-voice-status" data-status={status}>
            {status === "thinking" && <Loader2 size={16} />}
            {muted ? "ミュート中" : STATUS_LABEL[status]}
          </div>
          {errorMessage && <div class="tc-voice-error">{errorMessage}</div>}
        </div>

        <div class="tc-voice-transcript">
          {transcript.map((line) => (
            <div key={line.id} class="tc-voice-line" data-role={line.role}>
              {line.text}
            </div>
          ))}
          <div ref={transcriptEndRef} />
        </div>

        <div class="tc-voice-controls">
          <button
            type="button"
            class="tc-voice-btn"
            aria-pressed={muted}
            onClick={toggleMute}
            title={muted ? "ミュート解除" : "ミュート"}
          >
            {muted ? <MicOff size={20} /> : <Mic size={20} />}
          </button>
          <button type="button" class="tc-voice-btn tc-voice-btn-end" onClick={endCall} title="通話を終了">
            <PhoneOff size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}

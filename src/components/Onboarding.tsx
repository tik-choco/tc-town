import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  Sparkles,
  UserPlus,
  Check,
  X,
  ArrowLeft,
  ArrowRight,
  Globe,
  Users,
  MessagesSquare,
  Phone,
} from "lucide-preact";
import { LlmSettings } from '@tik-choco/mistai/preact';
import { useAppSettings } from '../hooks/useAppSettings';
import { localSettingsAdapter, TASK_IDS } from '../lib/llmSettings';
import catalogMessages from "../i18n/catalog.json";
import firstRunMessages from "../i18n/firstRun.json";
import { aiMessages } from '../i18n/ai';
import { createCharacter, getCharacter } from '../lib/characterStorage';
import "../styles/onboarding.css";

// First-run wizard shown by app.tsx as a modal overlay: welcome -> LLM
// connection -> first character -> feature tour. Every step is skippable and
// closing at any point counts as "done" (the flag is owned by the caller via
// `onClose`) — the settings screen can re-open it any time.

const STEP_COUNT = 4;

function inputValue(event: Event): string {
  return (event.target as HTMLInputElement).value;
}

export function Onboarding(props: { onClose: () => void; onTrySample: () => void; onCharacterSaved: (id: string) => void; trigger?: HTMLElement }) {
  const [step, setStep] = useState(0);
  const [characterBackStep, setCharacterBackStep] = useState(0);
  const titleId = useId();
  const sampleDescriptionId = useId();
  const createDescriptionId = useId();
  const nameId = useId();
  const nameErrorId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const trigger = props.trigger ?? document.activeElement;
    dialog.showModal();
    closeRef.current!.focus();

    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  useLayoutEffect(() => {
    if (step === 2) nameRef.current?.focus();
    else if (!dialogRef.current!.contains(document.activeElement)) closeRef.current!.focus();
  }, [step]);

  function handleTab(event: KeyboardEvent) {
    if (event.key !== "Tab" || event.defaultPrevented) return;
    const first = closeRef.current;
    const last = actionsRef.current?.lastElementChild as HTMLButtonElement | null;
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }

  const { language } = useAppSettings();
  const messages = firstRunMessages[language];
  const t = aiMessages(language);
  const [charName, setCharName] = useState('');
  const [createError, setCreateError] = useState<'characterNameRequired' | 'characterSaveFailed' | null>(null);
  const submitted = useRef(false);

  function openCharacterForm(backStep: number) {
    setCharacterBackStep(backStep);
    setStep(2);
  }

  function handleCreateCharacter(event: SubmitEvent) {
    event.preventDefault();
    if (submitted.current) return;
    const name = charName.trim();
    if (!name) {
      setCreateError('characterNameRequired');
      nameRef.current?.focus();
      return;
    }
    const character = createCharacter(name);
    if (!getCharacter(character.id)) {
      setCreateError('characterSaveFailed');
      return;
    }
    submitted.current = true;
    props.onCharacterSaved(character.id);
  }

  return (
    <dialog
      ref={dialogRef}
      class="ob-card"
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      onKeyDown={handleTab}
    >
      <h2 id={titleId} class="ob-dialog-title">{messages.dialogTitle}</h2>
      <button ref={closeRef} class="ob-close" type="button" onClick={props.onClose} title={messages.close} aria-label={messages.close}>
        <X size={18} />
      </button>

      {step === 0 && (
        <div class="ob-body">
          <div class="ob-hero">
            <Sparkles size={36} />
          </div>
          <h2 class="ob-title">{messages.welcome}</h2>
          <p class="ob-text">
            {messages.intro}
          </p>
          <div class="ob-choice">
            <button class="ob-btn" type="button" aria-describedby={sampleDescriptionId} onClick={props.onTrySample}>
              {catalogMessages[language].sampleAction}
            </button>
            <p id={sampleDescriptionId} class="ob-text ob-text-subtle">{messages.sampleDescription}</p>
          </div>
          <div class="ob-choice">
            <button class="ob-btn ob-btn-accent" type="button" aria-describedby={createDescriptionId} onClick={() => openCharacterForm(0)}>
              {catalogMessages[language].createCharacter}
            </button>
            <p id={createDescriptionId} class="ob-text ob-text-subtle">{messages.createDescription}</p>
          </div>
        </div>
      )}

      {step === 1 && <div class="ob-body ob-ai-settings"><LlmSettings locale={language} title={t.ai} localSettings={localSettingsAdapter} tasks={TASK_IDS.map(id => ({ id, label: t[id], reasoning: true }))} voice={{ tts: {}, stt: {} }} /></div>}

      {step === 2 && (
        <form class="ob-body" onSubmit={handleCreateCharacter}>
          <div class="ob-step-head">
            <UserPlus size={22} />
            <h2 class="ob-title">{messages.characterTitle}</h2>
          </div>
          <p class="ob-text">
            {messages.characterIntro}
          </p>
          <div class="ob-field">
            <label class="ob-label" htmlFor={nameId}>{messages.characterName}</label>
            <input
              ref={nameRef}
              id={nameId}
              class="ob-input"
              aria-invalid={createError === "characterNameRequired" || undefined}
              aria-describedby={createError ? nameErrorId : undefined}
              type="text"
              placeholder={messages.characterExample}
              value={charName}
              onInput={(e) => {
                setCharName(inputValue(e));
                setCreateError(null);
              }}
            />
          </div>
          <button class="ob-btn ob-btn-accent" type="submit">
            <UserPlus size={16} />
            {messages.create}
          </button>
          {createError && <p id={nameErrorId} class="ob-text" role="alert">{messages[createError]}</p>}
        </form>
      )}

      {step === 3 && (
        <div class="ob-body">
          <div class="ob-step-head">
            <Check size={22} />
            <h2 class="ob-title">{messages.ready}</h2>
          </div>
          <ul class="ob-feature-list">
            <li>
              <Users size={16} />
              <span>
                <strong>{messages.featureCharacters}</strong> — {messages.featureCharactersDescription}
              </span>
            </li>
            <li>
              <Globe size={16} />
              <span>
                <strong>{messages.featureWorlds}</strong> — {messages.featureWorldsDescription}
              </span>
            </li>
            <li>
              <MessagesSquare size={16} />
              <span>
                <strong>{messages.featureChat}</strong> — {messages.featureChatDescription}
              </span>
            </li>
            <li>
              <Phone size={16} />
              <span>
                <strong>{messages.featureCalls}</strong> — {messages.featureCallsDescription}
              </span>
            </li>
          </ul>
          <p class="ob-text ob-text-subtle">{messages.autosave}</p>
        </div>
      )}

      <footer class="ob-footer">
        <div class="ob-dots" aria-hidden="true">
          {Array.from({ length: STEP_COUNT }, (_, i) => (
            <span key={i} class={"ob-dot" + (i === step ? " is-active" : "")} />
          ))}
        </div>
        <div ref={actionsRef} class="ob-footer-actions">
          {step > 0 && step < 3 && (
            <button class="ob-btn" type="button" onClick={() => setStep(step === 2 ? characterBackStep : 0)}>
              <ArrowLeft size={16} />
              {messages.back}
            </button>
          )}
          {step === 0 && (
            <button class="ob-btn" type="button" onClick={() => setStep(1)}>
              {messages.configureModel}
              <ArrowRight size={16} />
            </button>
          )}
          {step === 1 && (
            <button class="ob-btn ob-btn-accent" type="button" onClick={() => openCharacterForm(1)}>
              {messages.saveAndContinue}
              <ArrowRight size={16} />
            </button>
          )}
          {step === 2 && (
            <button class="ob-btn" type="button" onClick={() => setStep(3)}>
              {messages.skipCharacter}
              <ArrowRight size={16} />
            </button>
          )}
          {step === 3 && (
            <button class="ob-btn ob-btn-accent" type="button" onClick={props.onClose}>
              <Check size={16} />
              {messages.done}
            </button>
          )}
        </div>
      </footer>
    </dialog>
  );
}

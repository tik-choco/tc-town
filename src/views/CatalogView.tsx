import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Trees,
  User,
  Clock,
  Download,
  RefreshCw,
  ChevronDown,
  Check,
  UserPlus,
  MessageCircle,
  EyeOff,
  Eye,
} from "lucide-preact";
import {
  hideAuthor,
  listHiddenAuthors,
  subscribeHiddenAuthors,
  unhideAuthor,
  type HiddenAuthor,
} from "../lib/plazaHiddenAuthors";
import {
  connectCatalog,
  disconnectCatalog,
  listCatalogEntries,
  subscribeCatalogDirectory,
  fetchAndImportCatalogCid,
  getCatalogProfile,
  setCatalogProfile,
  subscribeCatalogProfile,
  parseCatalogShareInput,
  shareLinkForCid,
  shortenPeerId,
  type CatalogEntry,
} from "../lib/catalog";
import { listCharacters, subscribeCharacters } from "../lib/characterStorage";
import { ensureDidIdentity } from "../crypto/didIdentity";
import { requestCharacterCreation, requestNavigate } from "../lib/navigation";
import { setPendingChatCharacterId } from "./ChatView";
import { ImportStatus } from "./ImportStatus";
import { PlazaStage } from "./PlazaStage";
import { useAppSettings } from "../hooks/useAppSettings";
import catalogMessages from "../i18n/catalog.json";
import "../styles/catalog.css";

// --- deep-link handoff ---------------------------------------------------------
// app.tsx resolves a `#catalog=<cid>` deep link into a pending cid *before*
// this view ever mounts (see resolveInitialView in app.tsx), then this view
// consumes it once on mount to pre-fill the share-link input.
// Plain module-level state rather than a prop so app.tsx's changes stay
// minimal (no need to thread the cid through the NAV/view-switch plumbing).
// null represents a malformed link, undefined means there is no pending link.
let pendingShareCid: string | null | undefined;

export function setPendingCatalogShareCid(cid: string | null): void {
  pendingShareCid = cid;
}

function inputValue(event: Event): string {
  return (event.target as HTMLInputElement).value;
}

function formatDate(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString("ja-JP");
  } catch {
    return "";
  }
}

type ConnectStatus = "connecting" | "connected" | "error" | "offline";
const CONNECT_TIMEOUT_MS = 15_000;
const EXAMPLE_SHARE_CID = "bafyexample";

interface EntryMessage {
  entryId: string;
  text: string;
  error?: boolean;
  /** Set on a successful import so the "会話する" CTA next to the message knows which character to preselect. */
  characterId?: string;
}

/** Preselects the given character then hands off to ChatView (see ChatView's setPendingChatCharacterId doc comment). */
function goToChat(characterId: string) {
  setPendingChatCharacterId(characterId);
  requestNavigate("chat");
}

/** ひろば (public character catalog): browse + import what others have published, import via a share link, and set the display name shown on my own published characters. */
export function CatalogView({ openSample, onSampleOpened }: {
  openSample?: boolean;
  onSampleOpened?: () => void;
}) {
  const { language } = useAppSettings();
  const messages = catalogMessages[language];
  const [sampleOpen, setSampleOpen] = useState(false);
  const firstReplyRef = useRef<HTMLButtonElement>(null);
  const showSample = sampleOpen || !!openSample;

  useEffect(() => {
    if (!openSample) return;
    setSampleOpen(true);
    firstReplyRef.current?.focus();
    onSampleOpened?.();
  }, [openSample, onSampleOpened]);

  const [sampleReply, setSampleReply] = useState<"garden" | "fountain" | null>(null);
  const [entries, setEntries] = useState<CatalogEntry[]>(() => listCatalogEntries());
  const [connectStatus, setConnectStatus] = useState<ConnectStatus>("connecting");
  // Set by beginConnect() each time it (re)starts an attempt; the effect
  // cleanup calls whichever one is current so a reconnect click that's still
  // in flight when the view unmounts doesn't clobber state after unmount.
  const connectCancelRef = useRef<() => void>(() => {});

  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  const [entryMessage, setEntryMessage] = useState<EntryMessage | null>(null);

  const shareHintId = useId();
  const profileHintId = useId();
  const shareInputRef = useRef<HTMLInputElement>(null);
  const focusPendingShareInput = useRef(false);
  const directoryHeadingRef = useRef<HTMLHeadingElement>(null);
  const [shareInput, setShareInput] = useState("");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareMessage, setShareMessage] = useState<{
    text: string;
    error?: boolean;
    characterId?: string;
  } | null>(null);
  // Share panel is collapsed by default (improvement 2); forced open below
  // whenever a deep-link cid is being consumed or there's an import in
  // flight/result to show, so the user never lands on a hidden result.
  const [shareOpen, setShareOpen] = useState(false);

  const [displayName, setDisplayName] = useState(() => getCatalogProfile().displayName);
  const profileDirtyRef = useRef(false);
  const profileTimer = useRef<number | undefined>(undefined);

  // 非表示にした投稿者（この端末の中だけに保存）。一覧からは外し、ここで解除できる。
  const [hiddenAuthors, setHiddenAuthors] = useState<HiddenAuthor[]>(() => listHiddenAuthors());
  useEffect(() => {
    const refresh = () => setHiddenAuthors(listHiddenAuthors());
    const unsubscribe = subscribeHiddenAuthors(refresh);
    refresh();
    return unsubscribe;
  }, []);
  const hiddenAuthorIds = useMemo(() => new Set(hiddenAuthors.map((author) => author.fromId)), [hiddenAuthors]);
  const visibleEntries = entries.filter((entry) => !hiddenAuthorIds.has(entry.fromId));

  // My own DID, used to tell "my own published characters" apart from
  // everyone else's in the directory grid (improvement 4). Mirrors
  // lib/plaza.ts's preparePlazaActors: best-effort, never fatal — a failure
  // just means we can't tell them apart, not that anything breaks.
  const [ownDid, setOwnDid] = useState<string | null>(null);

  // Ids of characters already present locally, used to flag directory
  // entries as already-imported (improvement 5). Recomputed whenever
  // characterStorage changes (this tab's import, or another tab's).
  const [importedIds, setImportedIds] = useState<Set<string>>(
    () => new Set(listCharacters().map((c) => c.id)),
  );

  // Join the catalog room for the lifetime of this view; leave on unmount.
  // Pulled out of the effect body so the "再接続" button (improvement 6) can
  // re-run the exact same attempt after a failure.
  function beginConnect() {
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
    const timeout = window.setTimeout(() => {
      cancel();
      disconnectCatalog();
      setConnectStatus("offline");
    }, CONNECT_TIMEOUT_MS);
    connectCancelRef.current = cancel;
    setConnectStatus("connecting");
    function finish(status: "connected" | "error") {
      if (cancelled) return;
      cancel();
      setConnectStatus(status);
    }
    void connectCatalog().then(() => finish("connected"), () => finish("error"));
  }

  useEffect(() => {
    beginConnect();
    return () => {
      connectCancelRef.current();
      disconnectCatalog();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleReconnect() {
    if (connectStatus === "connecting") return;
    if (connectStatus === "error") disconnectCatalog();
    beginConnect();
  }

  // Keep the directory list in sync (this tab or another, and as wires arrive).
  useEffect(() => {
    const refresh = () => setEntries(listCatalogEntries());
    const unsubscribe = subscribeCatalogDirectory(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // Resolve our own DID once on mount (best-effort — see ownDid's comment above).
  useEffect(() => {
    let cancelled = false;
    ensureDidIdentity()
      .then((identity) => {
        if (!cancelled) setOwnDid(identity.did);
      })
      .catch(() => {
        // Non-fatal — just means we can't tell our own entries apart from others'.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the already-imported set in sync with characterStorage so a
  // successful import (this tab or another) flips a card to "取り込み済み"
  // without needing a manual refresh.
  useEffect(() => {
    const refresh = () => setImportedIds(new Set(listCharacters().map((c) => c.id)));
    const unsubscribe = subscribeCharacters(refresh);
    refresh();
    return unsubscribe;
  }, []);

  // Keep the profile name in sync with other tabs, but never clobber an
  // in-flight (debounced) local edit.
  useEffect(() => {
    const refresh = () => {
      if (profileDirtyRef.current) return;
      setDisplayName(getCatalogProfile().displayName);
    };
    return subscribeCatalogProfile(refresh);
  }, []);

  useEffect(
    () => () => {
      if (profileTimer.current) window.clearTimeout(profileTimer.current);
    },
    [],
  );

  // Consume a pending share-link cid (set by app.tsx from a #catalog=<cid>
  // deep link) exactly once: open the panel and pre-fill the input so the
  // user can choose to import it.
  useEffect(() => {
    if (pendingShareCid === undefined) return;
    const cid = pendingShareCid;
    pendingShareCid = undefined;
    setShareOpen(true);
    if (cid === null) {
      setShareMessage({ text: messages.invalidShareLink, error: true });
      return;
    }
    focusPendingShareInput.current = true;
    setShareInput(cid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (shareOpen && focusPendingShareInput.current) {
      focusPendingShareInput.current = false;
      shareInputRef.current?.focus();
    }
    if (shareMessage?.error) {
      shareInputRef.current?.focus();
      shareInputRef.current?.select();
    }
  }, [shareOpen, shareMessage]);

  function scheduleProfileSave(next: string) {
    profileDirtyRef.current = true;
    if (profileTimer.current) window.clearTimeout(profileTimer.current);
    profileTimer.current = window.setTimeout(() => {
      profileDirtyRef.current = false;
      setCatalogProfile({ displayName: next });
    }, 500);
  }

  function flushProfileSave() {
    if (!profileDirtyRef.current) return;
    if (profileTimer.current) window.clearTimeout(profileTimer.current);
    profileDirtyRef.current = false;
    setCatalogProfile({ displayName });
  }

  async function handleImportEntry(entry: CatalogEntry) {
    if (busyEntryId) return;
    setBusyEntryId(entry.entryId);
    setEntryMessage(null);
    try {
      const result = await fetchAndImportCatalogCid(entry.cid);
      const success = result.vrmBlocked
        ? messages.importSuccessVrmNotAllowed
        : result.missingVrm
          ? messages.importSuccessWithoutVrm
          : messages.importSuccess;
      setEntryMessage({
        entryId: entry.entryId,
        text: success.replace("{name}", () => result.name),
        characterId: result.characterId,
      });
    } catch {
      setEntryMessage({
        entryId: entry.entryId,
        text: messages.importError,
        error: true,
      });
    } finally {
      setBusyEntryId(null);
    }
  }

  async function runShareImport(rawCid: string) {
    setShareBusy(true);
    setShareMessage(null);
    try {
      const result = await fetchAndImportCatalogCid(rawCid);
      if (parseCatalogShareInput(location.hash) === rawCid) {
        history.replaceState(history.state, "", location.pathname + location.search);
      }
      const success = result.vrmBlocked
        ? messages.importSuccessVrmNotAllowed
        : result.missingVrm
          ? messages.importSuccessWithoutVrm
          : messages.importSuccess;
      setShareMessage({
        text: success.replace("{name}", () => result.name),
        characterId: result.characterId,
      });
    } catch {
      setShareMessage({ text: messages.shareImportError, error: true });
    } finally {
      setShareBusy(false);
    }
  }

  function handleShareSubmit() {
    if (shareBusy) return;
    const cid = parseCatalogShareInput(shareInput);
    if (!cid) {
      setShareMessage({ text: messages.invalidShareLink, error: true });
      return;
    }
    void runShareImport(cid);
  }

  // The share panel must never be collapsed while there's an in-flight
  // import or a result to show (see the pending-cid effect's comment above)
  // — so the rendered `open` state ORs the user's own toggle with that.
  const shareDetailsOpen = shareOpen || shareBusy || shareMessage !== null;

  const offlineNotice = (
    <div class="cat-conn-error">
      <p class="cat-status cat-status-error" role="status">{messages.offline}</p>
      <button class="cat-btn cat-btn-tonal cat-reconnect-btn" type="button" onClick={handleReconnect}>
        <RefreshCw size={13} />
        {messages.retry}
      </button>
    </div>
  );

  return (
    <div class="cat-root">
      <header class="cat-page-head">
        <div class="cat-page-title">
          <Trees size={22} />
          <h2>{messages.title}</h2>
        </div>
        <span role="status" class={`cat-conn-status cat-conn-status-${connectStatus}`}>
          {connectStatus === "connected" && messages.connected}
          {(connectStatus === "error" || connectStatus === "offline") && messages.disconnected}
        </span>
      </header>
      {importedIds.size === 0 && (
        <div class="cat-panel cat-start">
          <p class="cat-hint">{messages.firstCharacter}</p>
          <div class="cat-first-character">
            <button class="cat-btn cat-btn-accent" type="button" onClick={requestCharacterCreation}>
              {messages.createCharacter}
            </button>
            <button
              class="cat-btn cat-btn-tonal"
              type="button"
              aria-expanded={showSample}
              onClick={() => setSampleOpen(!sampleOpen)}
            >
              {messages.sampleAction}
            </button>
          </div>
        </div>
      )}
      {connectStatus === "error" && (
        <div class="cat-conn-error">
          <p class="cat-status cat-status-error" role="alert">{messages.joinError}</p>
          <button class="cat-btn cat-btn-tonal cat-reconnect-btn" type="button" onClick={handleReconnect}>
            <RefreshCw size={13} />
            {messages.reconnect}
          </button>
        </div>
      )}
      {showSample && (
        <section class="cat-panel" aria-label={messages.sampleAction}>
          <p>{messages.sampleGreeting}</p>
          <div class="cat-first-character">
            <button ref={firstReplyRef} class="cat-btn cat-btn-tonal" type="button" aria-pressed={sampleReply === "garden"} onClick={() => setSampleReply("garden")}>
              {messages.sampleGardenReply}
            </button>
            <button class="cat-btn cat-btn-tonal" type="button" aria-pressed={sampleReply === "fountain"} onClick={() => setSampleReply("fountain")}>
              {messages.sampleFountainReply}
            </button>
          </div>
          <div role="status">
            {sampleReply && (sampleReply === "garden" ? messages.sampleGardenResponse : messages.sampleFountainResponse)}
          </div>
          {sampleReply && importedIds.size === 0 && (
            <div class="cat-first-character">
              <p class="cat-hint">{messages.sampleCreateHint}</p>
              <button class="cat-btn cat-btn-accent" type="button" onClick={requestCharacterCreation}>
                {messages.sampleCreateOwn}
              </button>
            </div>
          )}
        </section>
      )}

      <PlazaStage characterCount={importedIds.size} hiddenAuthorIds={hiddenAuthorIds}>
        <p class={connectStatus === "connecting" ? "cat-empty" : "cat-empty-live-region"} role="status">
          {connectStatus === "connecting" && (
            <><RefreshCw size={13} class="cat-spin-icon" aria-hidden="true" /> {messages.connecting}</>
          )}
        </p>
        {connectStatus === "offline" && offlineNotice}
      </PlazaStage>

      <section class="cat-panel cat-directory" aria-busy={connectStatus === "connecting"}>
        <div class="cat-panel-head">
          <h3 ref={directoryHeadingRef} tabIndex={-1}>{messages.directory}</h3>
        </div>

        {connectStatus === "offline" && offlineNotice}
        {visibleEntries.length === 0 ? (
          <div class="cat-empty-state">
            <Trees size={24} />
            {entries.length > 0 ? (
              <p class="cat-empty">{messages.allAuthorsHidden}</p>
            ) : (connectStatus === "connecting" || connectStatus === "connected") && (
              <p class="cat-empty">
                {connectStatus === "connecting" ? messages.connecting : messages.empty}
              </p>
            )}
            {importedIds.size > 0 && connectStatus !== "connecting" && (
              <button
                class="cat-btn cat-btn-tonal"
                type="button"
                onClick={() => requestNavigate("characters")}
              >
                <UserPlus size={14} />
                {messages.createCharacter}
              </button>
            )}
          </div>
        ) : (
          <div class="cat-grid">
            {visibleEntries.map((entry) => {
              // "自分" = published by my own DID (never worth importing back);
              // otherwise flag entries whose entryId already matches a local
              // character id (catalog publish uses the characterId as the
              // entryId — see lib/catalog.ts's publishCharacter) as already
              // imported so re-clicking is an obvious re-import, not a dupe.
              const isOwn = ownDid !== null && entry.fromId === ownDid;
              const alreadyImported = !isOwn && importedIds.has(entry.entryId);
              return (
                <article key={entry.entryId} class="cat-card">
                  <div class="cat-card-head">
                    <h4 class="cat-card-name">{entry.name || messages.unnamedCharacter}</h4>
                    <div class="cat-card-badges">
                      {isOwn && (
                        <span class="cat-badge" title={messages.ownCharacterTooltip}>
                          {messages.ownCharacter}
                        </span>
                      )}
                      {entry.hasVrm && (
                        <span class="cat-badge" title={messages.vrmTooltip}>
                          VRM
                        </span>
                      )}
                    </div>
                  </div>
                  <p class="cat-card-summary">{entry.summary || messages.noSummary}</p>
                  <div class="cat-card-meta">
                    <span class="cat-card-meta-item">
                      <User size={12} />
                      {entry.fromName || shortenPeerId(entry.fromId)}
                    </span>
                    <span class="cat-card-meta-item">
                      <Clock size={12} />
                      {formatDate(entry.updatedAt)}
                    </span>
                    {alreadyImported && (
                      <span class="cat-card-meta-item cat-card-imported">
                        <Check size={12} />
                        {messages.alreadyImported}
                      </span>
                    )}
                  </div>
                  {!isOwn && (
                    <>
                      <button
                        class="cat-btn cat-btn-tonal cat-card-import"
                        type="button"
                        onClick={() => void handleImportEntry(entry)}
                        disabled={busyEntryId === entry.entryId}
                      >
                        {busyEntryId === entry.entryId ? <span class="spinner" /> : <Download size={14} />}
                        {alreadyImported ? messages.reimportCharacter : messages.importCharacter}
                      </button>
                      <button
                        class="cat-btn cat-card-import"
                        type="button"
                        title={messages.hideAuthorHint}
                        onClick={() => hideAuthor(entry.fromId, entry.fromName)}
                      >
                        <EyeOff size={14} />
                        {messages.hideAuthor}
                      </button>
                    </>
                  )}
                  <ImportStatus message={entryMessage?.entryId === entry.entryId ? entryMessage : null} card>
                    {entryMessage?.entryId === entry.entryId && !entryMessage.error && entryMessage.characterId && (
                      <button
                        class="cat-btn cat-btn-tonal cat-chat-cta"
                        type="button"
                        onClick={() => goToChat(entryMessage.characterId!)}
                      >
                        <MessageCircle size={13} />
                        {messages.startChat}
                      </button>
                    )}
                  </ImportStatus>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {hiddenAuthors.length > 0 && (
        <section class="cat-panel">
          <div class="cat-panel-head">
            <h3>{messages.hiddenAuthorsTitle}</h3>
          </div>
          <p class="cat-hint">{messages.hiddenAuthorsHint}</p>
          <ul class="cat-hidden-author-list">
            {hiddenAuthors.map((author) => {
              const label = author.fromName || shortenPeerId(author.fromId);
              return (
                <li key={author.fromId} class="cat-hidden-author">
                  <span class="cat-card-meta-item">
                    <User size={12} />
                    {label}
                  </span>
                  <button
                    class="cat-btn cat-btn-tonal"
                    type="button"
                    aria-label={messages.unhideAuthorLabel.replace("{name}", () => label)}
                    onClick={() => unhideAuthor(author.fromId)}
                  >
                    <Eye size={14} />
                    {messages.unhideAuthor}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Settings-ish panels below the main content (improvement 1) and
          collapsed by default (improvement 2) since they're not something
          most visits need to touch. */}

      <details
        class="cat-panel cat-collapsible"
        open={shareDetailsOpen}
        onToggle={(e) => {
          const open = (e.currentTarget as HTMLDetailsElement).open;
          setShareOpen(open);
          // Closing while a result message is showing counts as dismissing it
          // — otherwise shareDetailsOpen would force the panel right back
          // open and it could never be collapsed again after an import.
          if (!open) setShareMessage(null);
        }}
      >
        <summary class="cat-collapsible-summary">
          <span class="cat-label">{messages.importFromShareLink}</span>
          <ChevronDown size={16} class="cat-collapsible-chevron" />
        </summary>
        <div class="cat-collapsible-body">
          <p class="cat-hint cat-share-hint" id={shareHintId}>
            {messages.shareLinkHint.replace("{example}", shareLinkForCid(EXAMPLE_SHARE_CID))}
          </p>
          <div class="cat-share-row">
            <input
              class="cat-input"
              type="text"
              ref={shareInputRef}
              aria-label={messages.shareLinkPlaceholder}
              aria-describedby={shareHintId}
              placeholder={messages.shareLinkPlaceholder}
              value={shareInput}
              onInput={(e) => setShareInput(inputValue(e))}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleShareSubmit();
              }}
            />
            <button
              class="cat-btn cat-btn-accent"
              type="button"
              onClick={handleShareSubmit}
              disabled={shareBusy || !shareInput.trim()}
            >
              {shareBusy ? <span class="spinner" /> : <Download size={16} />}
              {messages.importCharacter}
            </button>
          </div>
          <ImportStatus message={shareMessage}>
            {shareMessage?.error && (
              <button
                class="cat-btn cat-btn-tonal"
                type="button"
                onClick={() => directoryHeadingRef.current?.focus()}
              >
                {messages.browseCommunity}
              </button>
            )}
            {!shareMessage?.error && shareMessage?.characterId && (
              <button
                class="cat-btn cat-btn-tonal cat-chat-cta"
                type="button"
                onClick={() => goToChat(shareMessage.characterId!)}
              >
                <MessageCircle size={13} />
                {messages.startChat}
              </button>
            )}
          </ImportStatus>
        </div>
      </details>

      <details class="cat-panel cat-collapsible">
        <summary class="cat-collapsible-summary">
          <span class="cat-label">{messages.publicProfile}</span>
          <ChevronDown size={16} class="cat-collapsible-chevron" />
        </summary>
        <div class="cat-collapsible-body">
          <p class="cat-hint" id={profileHintId}>{messages.profileHint}</p>
          <input
            class="cat-input"
            type="text"
            aria-label={messages.profilePlaceholder}
            aria-describedby={profileHintId}
            placeholder={messages.profilePlaceholder}
            value={displayName}
            onInput={(e) => {
              const value = inputValue(e);
              setDisplayName(value);
              scheduleProfileSave(value);
            }}
            onBlur={flushProfileSave}
          />
        </div>
      </details>
    </div>
  );
}

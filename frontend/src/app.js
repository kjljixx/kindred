import { initScrollbars } from "./scrollbars.js";
import {
  createKindredEditor,
  bindToolbar,
  getPlain,
  getHtml,
  setHtml,
  refreshOverlay,
  plainToHtml,
  conflictDisplayHtml,
  parseConflictSegments,
  resolveBlockStateConflicts,
  conflictMarkerCount,
  htmlHasAlignConflict,
  htmlHasTableConflict,
  htmlHasListConflict,
  unresolvedMergeConflictCount,
  joinConflictBoth,
  formatConflictMarkers,
  isFormatOnlyConflict,
  stripHtml,
  mergeCleanEditsIntoMarked,
  resolveBlockConflictInEditor,
  resolveConflictInEditor,
  plainOffsetsToPmRange,
  plainOffsetForPmPos,
  expandMathNodesToText,
  normalizeMathNodes,
  captureViewAnchor,
  restoreViewAnchor,
  resolveAllConflictsToTheirs,
  htmlToEditorDoc,
} from "./tiptapEditor.js";
import { bindLongPress } from "./longPress.js";
import { loadColoris, loadHtmlDiff, preloadOptionalAssets } from "./optionalAssets.js";
import { warmPopularGoogleFonts } from "./fontCatalog.js";
import { alignTwoWay } from "./docAlign.js";
import { htmlToDoc, docToPlainText, htmlToPlainText, normalizeDoc, blockToHtml, isStructuralBlock, isTableBlock, stripKindredProtocol } from "./kindredSchema.js";
import { listDiffsFromAlignOps, resolveListConflictHtml, resolveAllListConflicts } from "./listAlign.js";
import * as markdownWasm from "markdown-wasm";
import DOMPurify from "dompurify";
import { createAnchorPlaceholders, createChatMarkdownStream, refreshChatAnchors, renderChatAnchor, renderReplacedSuggestion } from "./chatStreamMarkdown.js";
import { suggestionDiffParts } from "./suggestionDiff.js";
import {
  buildProseMirrorToGoogleDocsPositionMap,
  compareGoogleDocumentToEditorDoc,
  createGoogleDocument,
  editorDocumentTextDigest,
  googleDocumentTextDigest,
  fetchGoogleDocumentRevision,
  googleDocumentIdFromUrl,
  initialGoogleDocsPushProblems,
  needsGoogleDocsAuthentication,
  pullGoogleDocument as pullGoogleDocumentFromApi,
  pushGoogleDocument,
  googleDocsTransactionsFromEditorEvent,
} from "./gdocsSync.js";
import { assertGoogleDocsCompatibilityConfig, CONFIG } from "./config.js";
import { createGoogleDocsPoller, createGoogleDocsPushQueue } from "./gdocsSyncQueue.js";
import { createLocalChangeJournal, mergePendingEditsIntoPull } from "./gdocsRebase.js";
import {
  wantsStyledDiffExport,
  hasDiffMarkers,
  serializeDiffEditorHtml,
} from "./diffExport.js";
import {
  debugEnabled,
  debugEvent,
  debugOption,
  debugVerbose,
  startTrace,
  summarizeEditor,
} from "./debug.js";
import {
  resolveAllTableConflicts,
  resolveTableConflictHtml,
} from "./tableDaff.js";
import { escapeHtml } from "./htmlEscape.js";
import {
  UNFILED_FILTER,
  assignDraft,
  draftFolderName,
  emptyFolderState,
  filterDraftsByFolder,
  createFolder,
  deleteFolder,
  folderOptions,
  renameFolder,
  reorderFolder,
} from "./draftFolders.js";
import { suggestFolderWithJev } from "./jevFolderSuggester.js";

(() => {
  const DIFF_EQUAL = 0;
  const DIFF_INSERT = 1;
  const DIFF_DELETE = -1;
  const SAVE_DEBOUNCE_MS = 250;
  const UI_STATE_DEBOUNCE_MS = 300;
  let store = null;
  const storeReady = import("./gitStore.js").then(async ({ KindredGitStore }) => {
    store = KindredGitStore;
    await store.init();
    return store;
  });
  const EXPORT_FORMATS = [
    { id: "docx", label: "DOCX" },
    { id: "md", label: "Markdown" },
    { id: "html", label: "HTML" },
    { id: "txt", label: "Plain text" },
    { id: "pdf", label: "PDF" },
  ];
  let pandocModulePromise = null;
  const CHEVRON_SVG = `
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="3"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M 2.5 4.5 L 6 8 L 9.5 4.5"
      />
    </svg>
  `.trim();
  
  function loadPandocModule() {
    if (!pandocModulePromise) pandocModulePromise = import("./pandocConvert.js");
    return pandocModulePromise;
  }

  function warmPandocAfterStartup() {
    const warm = () => {
      if ("requestIdleCallback" in window) {
        window.requestIdleCallback(() => {
          void loadPandocModule().then(({ preloadPandoc }) => preloadPandoc());
        });
      } else {
        void loadPandocModule().then(({ preloadPandoc }) => preloadPandoc());
      }
    };
    window.setTimeout(warm, 3000);
  }

  function warmPopularFontsAfterIdle() {
    const warm = () => warmPopularGoogleFonts();
    if ("requestIdleCallback" in window) window.requestIdleCallback(warm, { timeout: 5000 });
    else window.setTimeout(warm, 1000);
  }

  const appRoot = document.getElementById("app");
  initScrollbars();
  const editor = document.getElementById("editor");
  const toolbarEl = document.getElementById("editor-toolbar");
  const feedbackEl = document.getElementById("feedback");
  const chatListEl = document.getElementById("chat-list");
  const draftListEl = document.getElementById("draft-list");
  const draftViewControls = document.getElementById("draft-view-controls");
  const draftFolderPicker = document.getElementById("draft-folder-picker");
  const draftFolderBtn = document.getElementById("draft-folder-btn");
  const draftFolderLabel = document.getElementById("draft-folder-label");
  const draftFolderMenu = document.getElementById("draft-folder-menu");
  const chatBackBtn = document.getElementById("chat-back-btn");
  const chatHeading = document.getElementById("chat-heading");
  const newChatBtn = document.getElementById("new-chat-btn");
  const paneModeCluster = document.getElementById("pane-mode-cluster");
  const gitPane = document.getElementById("git-pane");
  const gitDirtySection = document.getElementById("git-dirty-section");
  const gitDirtyModes = document.getElementById("git-dirty-modes");
  const gitBranchList = document.getElementById("git-branch-list");
  const gitCommitList = document.getElementById("git-commit-list");
  const gitNewBranchBtn = document.getElementById("git-new-branch");
  const chatComposer = document.getElementById("chat-composer");
  const chatInput = document.getElementById("chat-input");
  const chatCommentStrip = document.getElementById("chat-comment-strip");
  const chatSend = document.getElementById("chat-send");
  const statusEl = document.getElementById("status");
  const metaEl = document.getElementById("meta");
  const commitBtn = document.getElementById("commit-btn");
  const folderEditDoneBtn = document.getElementById("folder-edit-done-btn");
  const importBtn = document.getElementById("import-btn");
  const exportControls = document.getElementById("export-controls");
  const exportBtn = document.getElementById("export-btn");
  const exportMenuBtn = document.getElementById("export-menu-btn");
  const exportMenu = document.getElementById("export-menu");
  const transferControls = document.getElementById("transfer-controls");
  const transferMenuBtn = document.getElementById("transfer-menu-btn");
  const transferMenu = document.getElementById("transfer-menu");
  const transferFormatsBtn = document.getElementById("transfer-formats-btn");
  const transferExportFormats = document.getElementById("transfer-export-formats");
  const homeBtn = document.getElementById("home-btn");
  const draftHeaderSep = document.getElementById("draft-header-sep");
  const draftHeaderTitleEl = document.getElementById("draft-header-title");
  const draftHeaderTitleInput = document.getElementById("draft-header-title-input");
  const panes = document.getElementById("panes");
  const draftPane = document.getElementById("draft-pane");
  const divider = document.getElementById("divider");
  const workspaceActions = document.querySelectorAll("[data-workspace-action]");
  const compactLayout = window.matchMedia("(max-width: 770px)");
  const touchInput = window.matchMedia("(hover: none), (pointer: coarse)");

  const DEFAULT_MODEL = CONFIG.chat.model;
  let activeModel = DEFAULT_MODEL;

  async function refreshActiveModel() {
    try {
      const res = await fetch("/api/chat/model");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { model } = await res.json();
      if (model && model !== activeModel) {
        console.info(`kindred: chat model ${activeModel} -> ${model}`);
        activeModel = model;
        updateMeta();
      }
    } catch (err) {
      console.warn("kindred: could not refresh chat model", err);
    }
  }
  const EPHEMERAL_STATUS_MESSAGES = new Set([
    "google docs sync disabled for this branch",
    "suggestion applied",
    "restored into working tree",
    "nothing to commit",
    "nothing to export",
    "the requested character range is invalid",
    "suggestion could not be safely located in the current draft",
  ]);
  // HtmlDiff treats "<...>" as tags; shield raw "<" in plain text.
  const HTMLDIFF_LT = "\uE000";
  const HTMLDIFF_ACTION = { equal: 0, delete: 1, insert: 2, none: 3, replace: 4 };
  let diffsCacheKey = null;
  let diffsCacheParts = null;
  let statusDiffLoading = false;

  /** History overlay baseline (previous commit plain); not analysis. */
  let baseline = "";
  let baselineHtml = "";
  let currentText = "";
  let currentHtml = "";
  /** Working-tree body for auto-title + counts (not history / review markup). */
  let dirtyHtml = "";
  let dirtyText = "";
  let paneMode = "chat";
  let activeWorkspace = "draft";
  let wasCompactLayout = compactLayout.matches;
  let openingDraftId = null;
  let chatRecords = [];
  let activeChatId = null;
  /** @type {"list"|"thread"} */
  let chatView = "list";
  let chatBusy = false;
  let followChatStream = true;
  let draggingChatScrollbar = false;
  let composerDraft = "";
  let renamingChatId = null;
  let renderedChatId = null;
  let renderedDraftId = null;
  let markdownState = "loading";
  let editingChatMessage = null;
  let rendering = false;
  let converting = false;
  let applyingHistory = false;
  let draftCost = 0;
  let statusMessage = "";
  let statusLevel = "";
  let statusClearTimer = null;
  let drafts = [];
  let draftListGeneration = 0;
  let activeDraftId = null;
  let pendingDraftCreation = null;
  let browserRouteNavigation = Promise.resolve();
  let saveTimer = null;
  let uiSaveTimer = null;
  /** @type {{ destroy: Function, getState: Function, applyState: Function } | null} */
  let toolbarController = null;
  let commits = [];
  const markdownStarted = performance.now();
  const markdownTimeout = setTimeout(() => finishMarkdownInitialization(
    "error", new Error("markdown-wasm initialization timed out")
  ), 5000);
  function finishMarkdownInitialization(state, error = null) {
    if (markdownState !== "loading" && !(markdownState === "error" && state === "ready")) return;
    markdownState = state;
    clearTimeout(markdownTimeout);
    if (error) console.error("kindred: markdown-wasm failed to initialize", error);
    else console.info(`kindred: markdown-wasm ready in ${(performance.now() - markdownStarted).toFixed(0)} ms`);
    if (paneMode === "chat" && chatView === "thread" && !feedbackEl.hidden) {
      renderChatThread({ stickBottom: true });
      syncChatComposer();
    }
  }
  void markdownWasm.ready.then(
    () => finishMarkdownInitialization("ready"),
    (error) => finishMarkdownInitialization("error", error),
  );
  let activeCommitIndex = -1;
  let viewingOid = null;
  let headOid = null;
  let headPlain = "";
  let headHtml = "";
  let dirtyViewMode = "Text"; // "Diff" | "Text"
  let dirtyReviewing = false;
  let currentBranchName = "main";
  let branches = [];
  let hasConflict = false;
  let pendingMerge = null;
  let gitBusy = false;
  let workingDirty = false;
  let renamingDraftId = null;
  let renameSource = null; // "header" | "list"
  const DRAFT_ROW_SELECTOR = ".draft-item";
  const folderFilterStorageKey = "kindred-draft-folder-filter";
  const canHover = window.matchMedia("(hover: hover)").matches;
  /** "" shows every draft; otherwise UNFILED_FILTER or a folder id. */
  let draftFolderFilter = localStorage.getItem(folderFilterStorageKey) || "";
  let folderState = emptyFolderState();
  let editingFolders = false;
  let armedDeleteFolderId = "";
  let focusFolderNameId = "";
  let renamingFolderId = "";
  let placingFolderId = "";
  let stopPlacingListeners = null;
  console.info(`kindred: draft folder filter "${draftFolderFilter || "all"}", hover ${canHover ? "on" : "off"}`);
  /** @type {{ el: HTMLElement, anchor: HTMLElement, dismiss: Function } | null} */
  let moveMenu = null;
  /** @type {{ kind: "commit"|"branch", key: string } | null} */
  let renamingGit = null;

  let tipTap = null;
  let suppressEditorUpdate = false;
  let googleDocsSync = null;
  let googleDocsSyncInProgress = false;
  let googleDocsTransactionId = 0;
  let googleDocsSyncGeneration = 0;
  let googleDocsSyncErrorMessage = null;
  let googleDocsReconcile = null;
  let googleDocsPulling = false;
  let googleDocsPullRequired = false;
  const GOOGLE_DOCS_PAUSED_STATUS = "google doc changed; sync resumes after review";
  let googleDocsSyncPaused = false;
  const googleDocsTabId = crypto.randomUUID();
  let lastGoogleDocsActivity = Date.now();

  function reportGoogleDocsSync(event, detail, verbose = false) {
    window.dispatchEvent(new CustomEvent("kindred:google-docs-sync", {
      detail: { event, ...detail },
    }));
    if (verbose) {
      debugVerbose("gdocsSync", event, detail);
      return;
    }
    debugEvent("gdocsSync", event, detail);
  }

  const googleDocsQueue = createGoogleDocsPushQueue({
    report: (event, detail) => reportGoogleDocsSync(event, { ...googleDocsSyncState(), ...detail }),
  });
  const googleDocsPoller = createGoogleDocsPoller({ tick: syncGoogleDocs });
  const googleDocsJournal = createLocalChangeJournal();

  function googleDocsSyncState() {
    return {
      documentId: googleDocsSync?.documentId ?? null,
      revisionId: googleDocsSync?.revisionId ?? null,
      pendingTransactions: googleDocsQueue.size,
      inProgress: googleDocsSyncInProgress,
    };
  }

  function trackSkippedGoogleDocsChange(transaction, before, skipReason) {
    if (!googleDocsSync || !transaction.docChanged || skipReason === "rebase") return;
    if (transaction.getMeta("skipGoogleDocsSync")) {
      googleDocsJournal.record({ transaction, before, entry: null });
      return;
    }
    googleDocsJournal.invalidate(skipReason);
  }

  function replaceGoogleDocsSync(syncState) {
    googleDocsSyncGeneration += 1;
    googleDocsSync = syncState;
    googleDocsQueue.clear();
    googleDocsJournal.reset();
    googleDocsPullRequired = false;
    googleDocsReconcile = null;
    lastGoogleDocsActivity = Date.now();
    setGoogleDocsSyncPaused(false);
  }

  function isCurrentGoogleDocsSync(syncState, generation) {
    return Boolean(syncState) && googleDocsSyncGeneration === generation;
  }

  function setGoogleDocsSyncError(err) {
    setStatus(String(err.message || err), "danger");
    googleDocsSyncErrorMessage = statusMessage;
  }

  function clearGoogleDocsSyncError() {
    if (
      googleDocsSyncErrorMessage
      && statusLevel === "danger"
      && statusMessage === googleDocsSyncErrorMessage
    ) {
      setStatus("");
    }
    googleDocsSyncErrorMessage = null;
  }

  function verifyGoogleDocsPush(readbackDocument, expectedDoc, revisionId) {
    try {
      const result = compareGoogleDocumentToEditorDoc(readbackDocument, expectedDoc);
      const { mismatches, ...summary } = result;
      if (result.matches) {
        reportGoogleDocsSync("verify-ok", { ...googleDocsSyncState(), revisionId, ...summary });
        return;
      }
      const detail = { ...googleDocsSyncState(), revisionId, ...summary, mismatches };
      reportGoogleDocsSync("verify-mismatch", detail);
      console.error("[gdocsSync] push verification failed: Google Doc differs from what a pull would produce", detail);
      setStatus(
        `google docs push mismatch: ${result.mismatchCount} block(s) differ from pull (see console)`,
        "danger",
      );
    } catch (err) {
      console.error("[gdocsSync] push verification could not run", err);
      reportGoogleDocsSync("verify-error", { ...googleDocsSyncState(), error: String(err.message || err) });
    }
  }

  function settleGoogleDocsTransactions(entries, revisionId, extraDetail = {}) {
    entries.forEach(({ detail }) => {
      reportGoogleDocsSync("settled", {
        ...detail,
        ...extraDetail,
        revisionId,
        pendingTransactions: googleDocsQueue.size,
      });
    });
  }

  function dropGoogleDocsTransactions({ dropped, error }) {
    const reason = String(error.message || error);
    console.error(`[gdocsSync] dropping ${dropped.length} local edit(s) Google keeps rejecting; resetting the editor to the Google Doc`, error);
    reportGoogleDocsSync("dropped", {
      ...googleDocsSyncState(),
      droppedTransactions: dropped.map(({ detail }) => detail?.transactionId),
      error: reason,
    });
    settleGoogleDocsTransactions(dropped, googleDocsSync?.revisionId ?? null, { dropped: true });
    googleDocsReconcile = { discarded: dropped.length, reason };
    setStatus(`google docs rejected ${pluralize(dropped.length, "local edit")} (${reason}); resetting to the google doc`, "warn");
  }

  async function reconcileGoogleDocsAfterDrop(syncState, generation) {
    const discarded = googleDocsReconcile.discarded + googleDocsQueue.size;
    const pulled = await pullGoogleDocument({ clearPendingTransactions: true, syncState, generation });
    if (!pulled || !isCurrentGoogleDocsSync(syncState, generation)) {
      if (googleDocsReconcile && !googleDocsReconcile.warned) {
        console.warn("[gdocsSync] reset to the Google Doc did not finish; retrying on each poll until it does");
        googleDocsReconcile.warned = true;
      }
      return;
    }
    const { reason } = googleDocsReconcile;
    googleDocsReconcile = null;
    reportGoogleDocsSync("reconciled", { ...googleDocsSyncState(), discardedTransactions: discarded, error: reason });
    setStatus(
      `google docs rejected ${pluralize(discarded, "local edit")} (${reason}); they were discarded and the editor now matches the google doc`,
      "warn",
    );
  }

  function detectForeignGoogleDocsEdits({ readback, entries, remoteChangeDuringPush }, syncState) {
    if (!CONFIG.googleDocs.sync.detectForeignEditsAfterPush || remoteChangeDuringPush || !readback || !entries.length) return;
    const expectedText = editorDocumentTextDigest(entries.at(-1).expectedDoc);
    const googleText = googleDocumentTextDigest(readback.document);
    if (expectedText === googleText) return;
    googleDocsPullRequired = true;
    reportGoogleDocsSync("foreign-edits-detected", {
      ...googleDocsSyncState(),
      documentId: syncState.documentId,
      expectedChars: expectedText.length,
      googleChars: googleText.length,
    });
  }

  async function drainGoogleDocsTransactions(syncState, generation, { remoteMayBePresent = false } = {}) {
    assertGoogleDocsCompatibilityConfig(syncState);
    googleDocsQueue.entries().forEach(({ detail }) => reportGoogleDocsSync("started", detail));
    const result = await googleDocsQueue.drain(syncState, {
      readbackWhenEmpty: debugOption("verifyGoogleDocsPush"),
      onApplied: ({ entries, revisionId }) => {
        if (!isCurrentGoogleDocsSync(syncState, generation)) return;
        googleDocsSync = { ...googleDocsSync, revisionId };
        googleDocsJournal.settle(entries);
        if (!googleDocsQueue.size) googleDocsJournal.reset();
        if (remoteMayBePresent) googleDocsPullRequired = true;
        settleGoogleDocsTransactions(entries, revisionId);
      },
    });
    if (!isCurrentGoogleDocsSync(syncState, generation)) return;
    if (result.status === "dropped") {
      dropGoogleDocsTransactions(result);
      return;
    }
    if (result.status === "settled" && !remoteMayBePresent) detectForeignGoogleDocsEdits(result, syncState);
    if (result.status !== "settled" || !debugOption("verifyGoogleDocsPush")) return;
    if (result.remoteChangeDuringPush) {
      console.info("[gdocsSync] skipping push verification: the readback also contains a remote edit that the next poll will pull");
      return;
    }
    if (!result.readback) {
      console.warn("[gdocsSync] push verification skipped: the readback failed");
      return;
    }
    verifyGoogleDocsPush(result.readback.document, result.entries.at(-1).expectedDoc, result.revisionId);
  }

  function setGoogleDocsSyncPaused(paused) {
    if (googleDocsSyncPaused === paused) return;
    googleDocsSyncPaused = paused;
    refreshStatusLeft();
  }

  async function syncGoogleDocs() {
    if (!googleDocsSync || converting) return;
    googleDocsSyncInProgress = true;
    const syncState = googleDocsSync;
    const generation = googleDocsSyncGeneration;
    try {
      assertGoogleDocsCompatibilityConfig(syncState);
      if (googleDocsReconcile) {
        await reconcileGoogleDocsAfterDrop(syncState, generation);
        return;
      }
      const poll = await fetchGoogleDocumentRevision(syncState.documentId, {
        tabId: googleDocsTabId,
        background: document.hidden,
        idleSeconds: Math.min(86400, Math.max(0, (Date.now() - lastGoogleDocsActivity) / 1000)),
      });
      if (!isCurrentGoogleDocsSync(syncState, generation)) return;
      if (!poll.checked) return;
      const remoteRevisionId = poll.revisionId;
      clearGoogleDocsSyncError();
      const localChanged = googleDocsQueue.size > 0;
      const remoteChanged = remoteRevisionId !== syncState.revisionId;
      const remoteMayBePresent = remoteChanged || googleDocsPullRequired;
      if (remoteChanged) lastGoogleDocsActivity = Date.now();
      reportGoogleDocsSync("revision-poll", {
        ...googleDocsSyncState(),
        remoteRevisionId,
        localChanged,
        remoteChanged,
        pullRequired: googleDocsPullRequired,
      }, true);
      const reviewing = dirtyReviewing || pendingMerge;
      setGoogleDocsSyncPaused(Boolean(remoteChanged && reviewing));
      if (googleDocsSyncPaused) return;
      if (!localChanged && remoteMayBePresent) {
        await pullGoogleDocument({ clearPendingTransactions: false, syncState, generation });
        return;
      }
      if (!localChanged) return;
      if (googleDocsPullRequired && !googleDocsQueue.hasPartialJob) {
        await pullGoogleDocument({ clearPendingTransactions: false, syncState, generation });
        return;
      }
      await drainGoogleDocsTransactions(syncState, generation, { remoteMayBePresent });
      if (googleDocsReconcile) {
        await reconcileGoogleDocsAfterDrop(syncState, generation);
        return;
      }
      if ((remoteMayBePresent || googleDocsPullRequired) && isCurrentGoogleDocsSync(syncState, generation)) {
        await pullGoogleDocument({ clearPendingTransactions: false, syncState, generation });
      }
    } catch (err) {
      if (!isCurrentGoogleDocsSync(syncState, generation)) return;
      reportGoogleDocsSync("failed", {
        ...googleDocsSyncState(),
        error: String(err.message || err),
      });
      console.error(err);
      setGoogleDocsSyncError(err);
    } finally {
      googleDocsSyncInProgress = false;
    }
  }

  function startGoogleDocsPolling() {
    debugEvent("gdocsSync", "config", {
      sync: CONFIG.googleDocs.sync,
      verifyGoogleDocsPush: debugOption("verifyGoogleDocsPush"),
      compatibility: CONFIG.googleDocs.compatibility,
    });
    googleDocsPoller.start();
  }

  async function refreshGoogleDocsTarget() {
    if (!store || !activeDraftId || !currentBranchName) {
      replaceGoogleDocsSync(null);
      return;
    }
    const target = await store.getBranchSync(activeDraftId, currentBranchName);
    if (target?.documentId === googleDocsSync?.documentId) return;
    replaceGoogleDocsSync(target?.documentId
      ? { documentId: target.documentId, revisionId: null }
      : null);
  }

  function syncOverlayFromState() {
    if (!tipTap) return;
    debugEvent("app", "syncOverlay:start", {
      dirtyViewMode,
      dirtyReviewing,
      viewingHistory: isViewingHistory(),
      currentText,
      currentHtml,
    });
    const unresolved = unresolvedMergeConflictCount(currentHtml);
    const inConflictMode =
      dirtyReviewing || (!!pendingMerge && unresolved > 0);
    const marked = inConflictMode && unresolved > 0 ? currentHtml : "";
    const viewing = isViewingHistory();
    const conflictMode = dirtyReviewing ? "review" : "merge";
    const wasSuppressed = suppressEditorUpdate;
    suppressEditorUpdate = true;
    try {
      if (marked) {
        refreshOverlay(tipTap, {
          baseline: "",
          currentPlain: "",
          highlight: null,
          markedHtml: marked,
          conflictMode,
          showConflictChrome: inConflictMode,
          formatHunks: [],
          imageDiffs: null,
        });
        if (store) void store.hydrateImageElements(activeDraftId, editor, viewingOid);
      } else if (dirtyViewMode === "Diff") {
        // Diff paints text offsets; expand mathLive atoms so the editor is real text.
        expandMathNodesToText(tipTap);
        // Dirty: vs HEAD. History: vs previous commit (baseline set by loadSnapshotState).
        const basePlain = viewing ? baseline : headPlain;
        const baseHtml = viewing ? baselineHtml : headHtml;
        const baseDoc = htmlToDoc(baseHtml || "<p></p>");
        const currentDoc = normalizeDoc(tipTap.getJSON());
        const ops = alignTwoWay(baseDoc, currentDoc);
        const parts = diffs(basePlain, currentText, baseDoc, currentDoc);
        const formatHunks = store.formatHunksFromDiff(
          baseHtml,
          currentHtml,
          parts
        );
        debugEvent("diff", "format-hunks", {
          count: formatHunks.length,
          hunks: JSON.stringify(
            formatHunks.map(({ from, to, oldHtml, differing }) => ({
              from,
              to,
              currentText: currentText.slice(from, to),
              differing,
              oldHtml,
            })),
            null,
            2,
          ),
        });
        debugEvent("diff", "overlay-input", {
          viewing,
          basePlain,
          currentText,
          opCount: ops.length,
          parts,
          formatHunks,
          imageDiffs: imageDiffsFromOps(ops),
          tableDiffs: tableDiffsFromOps(ops),
          listDiffs: listDiffsFromOps(ops),
        });
        refreshOverlay(tipTap, {
          baseline: basePlain,
          currentPlain: currentText,
          highlight: null,
          markedHtml: "",
          conflictMode,
          showConflictChrome: inConflictMode,
          formatHunks,
          imageDiffs: imageDiffsFromOps(ops),
          tableDiffs: tableDiffsFromOps(ops),
          listDiffs: listDiffsFromOps(ops),
        });
        if (store) void store.hydrateImageElements(activeDraftId, editor, viewingOid);
      } else {
        refreshOverlay(tipTap, {
          baseline: "",
          currentPlain: currentText,
          highlight: null,
          showDiffs: false,
          markedHtml: "",
          conflictMode,
          showConflictChrome: inConflictMode,
          formatHunks: [],
          imageDiffs: null,
          tableDiffs: null,
          listDiffs: null,
        });
      }
    } finally {
      suppressEditorUpdate = wasSuppressed;
      debugEvent("app", "syncOverlay:end", { suppressEditorUpdate });
    }
  }

  function imageInfo(node) {
    if (node?.type !== "image" || !node.attrs?.src) return null;
    return {
      src: node.attrs.src,
      alt: node.attrs.alt || "",
      title: node.attrs.title || "",
    };
  }

  function sameImage(a, b) {
    return a?.src === b?.src && a?.alt === b?.alt && a?.title === b?.title;
  }

  function imageDiffsFromOps(ops) {
    const added = [];
    const deleted = [];
    for (const op of ops) {
      const base = imageInfo(op.base);
      const current = imageInfo(op.theirs || op.node);
      if (op.type === "insert" && op.side === "theirs" && current) {
        added.push(current);
      } else if (op.type === "delete" && op.side === "theirs" && base) {
        deleted.push(base);
      } else if (op.type === "replace" && !sameImage(base, current)) {
        if (base) deleted.push(base);
        if (current) added.push(current);
      }
    }
    return added.length || deleted.length ? { added, deleted } : null;
  }

  function tableDiffsFromOps(ops) {
    const added = [];
    const deleted = [];
    const replacements = [];
  
    for (const op of ops) {
      if (op.type === "insert" && op.side === "theirs" && isTableBlock(op.theirs || op.node)) {
        added.push(blockToHtml(op.theirs || op.node));
      } else if (op.type === "delete" && op.side === "theirs" && isTableBlock(op.base || op.ours)) {
        deleted.push(blockToHtml(op.base || op.ours));
      } else if (op.type === "replace" && (isTableBlock(op.base) || isTableBlock(op.theirs))) {
        const oldHtml = isTableBlock(op.base) ? blockToHtml(op.base) : "";
        const newHtml = isTableBlock(op.theirs) ? blockToHtml(op.theirs) : "";
        if (oldHtml && newHtml) {
          replacements.push({ oldHtml, newHtml });
          added.push(newHtml);
        } else if (oldHtml) {
          deleted.push(oldHtml);
        } else if (newHtml) {
          added.push(newHtml);
        }
      }
    }
  
    return added.length || deleted.length || replacements.length
      ? { added, deleted, replacements }
      : null;
  }
  
  function listDiffsFromOps(ops) {
    return listDiffsFromAlignOps(ops);
  }

  async function htmlAtCommitOid(oid) {
    if (!oid || !activeDraftId || !store) return "";
    const snap = await store.readAtCommit(activeDraftId, oid);
    return snap.html || snap.text || "";
  }

  async function refreshHeadPlain() {
    if (!headOid) {
      headPlain = "";
      headHtml = "";
      return;
    }
    headHtml = await htmlAtCommitOid(headOid);
    headPlain = store.htmlToPlain(headHtml);
  }

  /** Snapshot of the commit before `index` (oldest→newest), or empty if none. */
  async function previousCommitSnap(index) {
    if (index <= 0 || !commits.length) return { plain: "", html: "" };
    const html = await htmlAtCommitOid(commits[index - 1].oid);
    return { html, plain: store.htmlToPlain(html) };
  }

  function pullFromEditor() {
    if (!tipTap) return;
    if (suppressEditorUpdate) {
      debugEvent("app", "pullFromEditor:skipped", { reason: "suppressEditorUpdate" });
      return;
    }
    const before = { currentHtml, currentText };
    if (conflictMarkerCount(currentHtml) > 0) {
      const tipHtml = getHtml(tipTap);
      const merged = mergeCleanEditsIntoMarked(currentHtml, tipHtml);
      if (merged != null) currentHtml = merged;
      currentText = getPlain(tipTap);
      debugEvent("app", "pullFromEditor", {
        mode: "conflict-marked",
        before,
        after: { currentHtml, currentText },
        editor: summarizeEditor(tipTap),
      });
      return;
    }
    currentHtml = getHtml(tipTap);
    currentText = getPlain(tipTap);
    debugEvent("app", "pullFromEditor", {
      mode: "clean",
      before,
      after: { currentHtml, currentText },
      editor: summarizeEditor(tipTap),
    });
  }

  tipTap = createKindredEditor({
    element: editor,
    content: "",
    diffsFn: (a, b) => diffs(a, b),
    onConflictAction: (action, index) => handleConflictAction(action, index),
    onAlignConflictAction: (action, paraPos) => handleAlignConflictAction(action, paraPos),
    onTableConflictAction: (action, tablePos, conflictId) =>
      handleTableConflictAction(action, tablePos, conflictId),
    onListConflictAction: (action, listPos, conflictId) =>
      handleListConflictAction(action, listPos, conflictId),
    googleDocsCompatibility: {
      disableTrailingNode: CONFIG.googleDocs.compatibility.disableTrailingNode,
      mergeAdjacentLists: () => CONFIG.googleDocs.compatibility.mergeAdjacentLists,
      preserveInitialTableParagraph: () => CONFIG.googleDocs.compatibility.preserveInitialTableParagraph,
      requireTableSeparatorParagraphs: () => CONFIG.googleDocs.compatibility.requireTableSeparatorParagraphs,
      requireParagraphsAroundTables: () => CONFIG.googleDocs.compatibility.requireParagraphsAroundTables,
      keepTablesOutOfLists: () => CONFIG.googleDocs.compatibility.keepTablesOutOfLists,
      deleteTextOnlyAcrossTableBoundaries: () => CONFIG.googleDocs.compatibility.deleteTextOnlyAcrossTableBoundaries,
      pasteParagraphsAsListItems: () => CONFIG.googleDocs.compatibility.pasteParagraphsAsListItems,
      splitMultiParagraphListItems: () => CONFIG.googleDocs.compatibility.splitMultiParagraphListItems,
      matchNestedListTypeToParent: () => CONFIG.googleDocs.compatibility.matchNestedListTypeToParent,
    },
    onTransaction: (event) => {
      let queuedTransaction = false;
      const eventTransactions = googleDocsTransactionsFromEditorEvent(event);
      for (const { transaction: currentTransaction, before, expectedDoc } of eventTransactions) {
        const transactionId = ++googleDocsTransactionId;
        const skipReason = currentTransaction.getMeta("skipGoogleDocsSync")
          || (!googleDocsSync
          ? "not-pulled"
          : !currentTransaction.docChanged
            ? "selection-only"
            : suppressEditorUpdate
              ? "suppressed-editor-update"
              : converting && !googleDocsPulling
                ? "converting"
                : null);
        const detail = {
          transactionId,
          docChanged: currentTransaction.docChanged,
          skipReason,
          revisionId: googleDocsSync?.revisionId ?? null,
          selection: {
            from: currentTransaction.selection.from,
            to: currentTransaction.selection.to,
          },
          steps: currentTransaction.steps.map((step) => step.toJSON()),
        };
        reportGoogleDocsSync("transaction", detail, true);
        if (skipReason) {
          trackSkippedGoogleDocsChange(currentTransaction, before, skipReason);
          reportGoogleDocsSync("skipped", detail);
          continue;
        }
        const entry = {
          transaction: currentTransaction,
          before,
          expectedDoc,
          detail,
        };
        googleDocsQueue.push(entry);
        googleDocsJournal.record({ transaction: currentTransaction, before, entry });
        lastGoogleDocsActivity = Date.now();
        queuedTransaction = true;
        reportGoogleDocsSync("queued", {
          ...detail,
          pendingTransactions: googleDocsQueue.size,
        });
      }
      if (queuedTransaction) void googleDocsPoller.trigger();
    },
    onUpdate: () => {
      if (
        suppressEditorUpdate ||
        rendering ||
        converting ||
        applyingHistory ||
        gitBusy ||
        isViewingHistory()
      ) {
        debugEvent("app", "editorUpdate:skipped", {
          suppressEditorUpdate,
          rendering,
          converting,
          applyingHistory,
          gitBusy,
          viewingHistory: isViewingHistory(),
        });
        return;
      }
      if (debugEnabled("app")) {
        debugEvent("app", "editorUpdate", { editor: summarizeEditor(tipTap) });
      }
      pullFromEditor();
      if (store) void store.hydrateImageElements(activeDraftId, editor, viewingOid);
      syncDirtyBodyFromCurrent();
      if (pendingMerge || hasConflict || htmlHasAlignConflict(currentHtml) || htmlHasTableConflict(currentHtml) || htmlHasListConflict(currentHtml)) {
        syncMergeStatus();
      }
      refreshStatusLeft();
      workingDirty = true;
      updateMeta();
      updateCommitBtn();
      syncOverlayFromState();
      syncHeaderTitle();
      const draftIdAtUpdate = activeDraftId;
      void ensureDraftForText(currentText).then(() => {
        if (
          activeDraftId === draftIdAtUpdate &&
          renderedDraftId === activeDraftId &&
          renderedChatId &&
          renderedChatId === activeChatId &&
          paneMode === "chat" &&
          chatView === "thread" &&
          !feedbackEl.hidden
        ) {
          refreshChatAnchors(feedbackEl, resolveTextAnchor, chatSuggestionDiffParts);
          highlightCommentAnchors();
        } else {
          syncRightPane();
        }
        updateMeta();
        updateCommitBtn();
      });
      persistActiveDraftSoon();
    },
    placeholder: editor.dataset.placeholder || "Paste or type text here. Paste Google Docs link to begin sync. Double-click to import.",
  });
  tipTap.on("kindredImage", async ({ file }) => {
    try {
      if (!activeDraftId) await createDraft("");
      const src = await store.addImage(activeDraftId, file);
      tipTap.chain().focus().setImage({ src, alt: file.name }).run();
      await store.hydrateImageElements(activeDraftId, editor);
    } catch (err) {
      setStatus(String(err.message || err), "danger");
    }
  });
  tipTap.on("selectionUpdate", () => {
    refreshStatusLeft();
    persistUiStateSoon();
  });
  toolbarController = bindToolbar(tipTap, toolbarEl, {
    onStateChange: () => persistUiStateSoon(),
  });
  editor.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Tab" || e.shiftKey || activeDraftId || draftListEl.hidden) return;
      const firstDraft = draftListEl.querySelector(DRAFT_ROW_SELECTOR);
      if (!firstDraft) return;
      e.preventDefault();
      e.stopPropagation();
      focusDraftItem(firstDraft);
    },
    { capture: true }
  );
  editor.addEventListener(
    "paste",
    (e) => {
      if (activeDraftId) return;
      const link = e.clipboardData?.getData("text/plain") || "";
      if (!googleDocumentIdFromUrl(link)) return;
      e.preventDefault();
      e.stopPropagation();
      void syncGoogleDocumentFromLink(link, { createDraftIfNeeded: true }).catch((err) => {
        console.error(err);
        setStatus(String(err.message || err), "danger");
      });
    },
    { capture: true },
  );
  editor?.addEventListener("scroll", () => persistUiStateSoon(), { passive: true });
  const editorPaddingStorageKey = "kindred-editor-padding-left-ratio";
  let paddingDrag = null;
  const minEditorPadding = Number.parseFloat(getComputedStyle(editor).paddingLeft) || 0;
  const editorPaddingHit = (clientX) => {
    const rect = editor.getBoundingClientRect();
    const paddingLeft = Number.parseFloat(getComputedStyle(editor).paddingLeft) || 0;
    return clientX >= rect.left && clientX <= rect.left + paddingLeft;
  };
  const setEditorPadding = (paddingLeft) => {
    const maxEditorPadding = Math.max(minEditorPadding, editor.clientWidth / 2);
    const nextPadding = Math.min(maxEditorPadding, Math.max(minEditorPadding, paddingLeft));
    setEditorPaddingRatio(nextPadding / draftPane.clientWidth);
  };
  const setEditorPaddingRatio = (ratio) => {
    draftPane.style.setProperty("--editor-padding-left", `${ratio * 100}%`);
    localStorage.setItem(editorPaddingStorageKey, String(ratio));
  };
  const savedEditorPaddingRatio = Number.parseFloat(localStorage.getItem(editorPaddingStorageKey));
  if (Number.isFinite(savedEditorPaddingRatio)) setEditorPaddingRatio(savedEditorPaddingRatio);
  editor.addEventListener("pointermove", (e) => {
    if (paddingDrag) {
      e.preventDefault();
      setEditorPadding(paddingDrag.startPadding + e.clientX - paddingDrag.startX);
      return;
    }
    editor.classList.toggle("is-padding-resizable", editorPaddingHit(e.clientX));
  });
  editor.addEventListener("pointerleave", () => {
    if (!paddingDrag) editor.classList.remove("is-padding-resizable");
  });
  editor.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !editorPaddingHit(e.clientX)) return;
    const paddingLeft = Number.parseFloat(getComputedStyle(editor).paddingLeft) || 0;
    paddingDrag = { startPadding: paddingLeft, startX: e.clientX };
    editor.classList.remove("is-padding-resizable");
    editor.classList.add("is-padding-resizing");
    editor.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  const stopPaddingDrag = () => {
    paddingDrag = null;
    editor.classList.remove("is-padding-resizing");
  };
  editor.addEventListener("pointerup", stopPaddingDrag);
  editor.addEventListener("pointercancel", stopPaddingDrag);
  resetEditorState({ text: "" });
  requestAnimationFrame(() => tipTap?.commands.focus());
  toolbarEl.querySelectorAll(".toolbar-color")?.forEach((el) => {
    el.addEventListener("pointerdown", () => {
      void loadColoris().catch((error) => console.warn("Color picker failed to load:", error));
    }, { once: true });
  });
  preloadOptionalAssets();

  const stashChatKeptSelection = () => {
    if (!tipTap) return;
    const { from, to } = tipTap.state.selection;
    tipTap.commands.setKeptSelection({ from, to });
  };
  const markChatComposerKeep = () => {
    chatComposer.dataset.keepSelection = "1";
    stashChatKeptSelection();
  };

  // Whole composer (input, Send, padding) is a keep-target — not focus-only.
  chatComposer.addEventListener("pointerdown", markChatComposerKeep);
  chatComposer.addEventListener("focusin", markChatComposerKeep);
  chatComposer.addEventListener("focusout", () => {
    requestAnimationFrame(() => {
      if (chatComposer.contains(document.activeElement)) return;
      if (chatComposer.dataset.keepSelection === "1") return;
      const active = document.activeElement;
      if (
        active &&
        toolbarEl &&
        (active === toolbarEl.querySelector("[data-font-size]") ||
          active === toolbarEl.querySelector("[data-font-family]") ||
          active === toolbarEl.querySelector("[data-font-family-trigger]") ||
          active === toolbarEl.querySelector("[data-color-input]") ||
          active?.closest?.("[data-font-family-panel]"))
      ) {
        return;
      }
      if (document.querySelector(".clr-picker.clr-open")) return;
      tipTap?.commands.clearKeptSelection();
    });
  });
  document.addEventListener("pointerdown", (e) => {
    if (e.target.closest?.("#chat-composer")) return;
    if (chatComposer.dataset.keepSelection !== "1") return;
    delete chatComposer.dataset.keepSelection;
  });
  tipTap.on("focus", () => {
    delete chatComposer.dataset.keepSelection;
  });

  function clearHistory() {
    tipTap?.commands.clearHistory?.();
  }

  function isViewingHistory() {
    return !!viewingOid;
  }

  function setEditorEditable(editable) {
    tipTap?.setEditable(editable);
  }

  function focusEditorSoon({ allowHome = false } = {}) {
    if (!tipTap || (!activeDraftId && !allowHome) || isViewingHistory()) return;
    requestAnimationFrame(() => tipTap?.commands.focus());
  }

  async function withViewAnchor(action) {
    const viewAnchor = captureViewAnchor(tipTap, editor);
    await action();
    const restore = () => restoreViewAnchor(tipTap, editor, viewAnchor);
    restore();
    // Tiptap's deferred focus() scrolls the caret into view; restore again after it.
    requestAnimationFrame(() => requestAnimationFrame(restore));
  }

  function editorIsEmpty() {
    return !(currentText || "");
  }

  /** True when there is exportable WT/base body (conflict views omit sides from plain text). */
  function hasExportableBody() {
    if (isViewingHistory()) return !!currentText || currentHtml !== "<p></p>";
    if (dirtyText || "") return true;
    if ((dirtyHtml || "").trim() && dirtyHtml !== "<p></p>") return true;
    if (unresolvedMergeConflictCount(currentHtml) > 0) {
      const side = dirtyReviewing
        ? htmlTakingTheirs(currentHtml)
        : htmlTakingOurs(currentHtml);
      const plain = store ? store.htmlToPlain(side) : "";
      return Boolean(plain || "");
    }
    return !editorIsEmpty();
  }

  /**
   * Clean HTML for export (never conflict protocol).
   * Dirty review → working-tree (theirs); live merge → base branch (ours).
   */
  function htmlForExport(formatId = CONFIG.export.defaultFormat) {
    const html = currentHtml || "<p></p>";
    if (unresolvedMergeConflictCount(html) > 0) {
      return dirtyReviewing ? htmlTakingTheirs(html) : htmlTakingOurs(html);
    }
    const textHtml = isViewingHistory() ? html : dirtyHtml || html;
    const wantsStyled = wantsStyledDiffExport(CONFIG, dirtyViewMode, formatId);
    if (wantsStyled && tipTap) {
      const styledHtml = serializeDiffEditorHtml(tipTap);
      if (hasDiffMarkers(styledHtml)) return styledHtml;
    }
    return textHtml;
  }

  function setExportMenuOpen(open) {
    const next = !!open && !exportMenuBtn.disabled && !exportControls.hidden;
    exportMenu.hidden = !next;
    exportMenuBtn.setAttribute("aria-expanded", next ? "true" : "false");
    exportControls.classList.toggle("is-open", next);
  }

  function setTransferMenuOpen(open) {
    const next = !!open && !transferControls.hidden &&
      (!importBtn.disabled || !exportBtn.disabled);
    transferMenu.hidden = !next;
    transferMenuBtn.setAttribute("aria-expanded", String(next));
    if (!next) setTransferFormatsOpen(false);
  }

  function setTransferFormatsOpen(open) {
    const next = !!open && !transferMenu.hidden && !exportBtn.disabled;
    transferExportFormats.hidden = !next;
    transferFormatsBtn.setAttribute("aria-expanded", String(next));
  }

  function updateExportBtn() {
    const exportDisabled =
      converting || gitBusy || !hasExportableBody();
    importBtn.hidden = !activeDraftId;
    exportControls.hidden = !activeDraftId;
    transferControls.hidden = !activeDraftId;
    importBtn.disabled = !canOpenImportDialog();
    exportBtn.disabled = exportDisabled;
    exportMenuBtn.disabled = exportDisabled;
    transferMenu.querySelector('[data-transfer-action="import"]').disabled = importBtn.disabled;
    transferMenu.querySelector('[data-transfer-action="export"]').disabled = exportDisabled;
    transferFormatsBtn.disabled = exportDisabled;
    transferExportFormats.querySelectorAll("button").forEach((item) => {
      item.disabled = exportDisabled;
    });
    if (exportDisabled) setTransferFormatsOpen(false);
    transferMenuBtn.disabled = importBtn.disabled && exportDisabled;
    if (transferMenuBtn.disabled || !activeDraftId) setTransferMenuOpen(false);
    if (exportDisabled || !activeDraftId) setExportMenuOpen(false);
  }

  function updateCommitBtn() {
    const unresolved = unresolvedMergeConflictCount(currentHtml) > 0;
    const finishMerge = !!(pendingMerge && !unresolved);
    // Dirty review: Commit stays enabled; unresolved hunks auto-keep Dirty on commit.
    // Use hasExportableBody — conflict display anchors can make getPlain() empty.
    const blockCommitForConflicts = unresolved && !dirtyReviewing;
    commitBtn.hidden = !activeDraftId || paneMode !== "git";
    commitBtn.textContent = pendingMerge ? "Merge" : "Commit";
    commitBtn.disabled =
      converting ||
      gitBusy ||
      !hasExportableBody() ||
      isViewingHistory() ||
      blockCommitForConflicts ||
      (!workingDirty && !finishMerge);
    updateExportBtn();
  }

  async function refreshWorkingDirty() {
    if (!activeDraftId || !store) {
      workingDirty = false;
      updateCommitBtn();
      return;
    }
    try {
      workingDirty = await store.isDirty(activeDraftId);
    } catch (err) {
      console.warn("kindred: dirty check failed", err);
      workingDirty = true;
    }
    updateCommitBtn();
    if (paneMode === "git") {
      renderGitPane();
    }
  }

  function syncPaneModeTabs() {
    paneModeCluster.querySelectorAll(".tab[data-pane]").forEach((t) => {
      const on = t.dataset.pane === paneMode;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", on ? "true" : "false");
    });
    paneModeCluster.querySelectorAll(".tab-group").forEach((g) => {
      g.classList.toggle("is-active", g.dataset.group === paneMode);
    });
  }

  function getLayoutMode() {
    if (!compactLayout.matches) return "wide";
    return touchInput.matches ? "touch" : "narrowDesktop";
  }

  function syncWorkspaceNavigation() {
    if (getLayoutMode() === "wide") {
      setTransferMenuOpen(false);
      delete appRoot.dataset.workspace;
      delete appRoot.dataset.homeWorkspace;
      return;
    }
    if (getLayoutMode() !== "narrowDesktop") setTransferMenuOpen(false);
    appRoot.dataset.homeWorkspace = String(!activeDraftId);
    appRoot.dataset.workspace = activeWorkspace;
    workspaceActions.forEach((tab) => {
      const workspace = tab.dataset.workspaceAction;
      const active = workspace === activeWorkspace;
      const home = !activeDraftId;
      tab.hidden = home && workspace === "history";
      const label = workspace === "draft" ? (home ? "New" : "Draft")
        : workspace === "chat" ? (home ? "Drafts" : "Chat") : "Git";
      const labelElement = tab.querySelector(".workspace-tab-label");
      if (labelElement) {
        labelElement.textContent = label;
        tab.setAttribute("aria-label", label);
        tab.title = label;
      } else {
        tab.textContent = label;
      }
      tab.setAttribute("aria-current", active ? "page" : "false");
      if (tab.getAttribute("role") === "tab") tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.classList.toggle("active", active);
    });
  }

  function setWorkspace(next) {
    if (next !== "draft" && next !== "chat" && next !== "history") return;
    activeWorkspace = next;
    if (!activeDraftId) clearEditorForHome();
    if (next === "chat") setPaneMode("chat");
    if (next === "history") setPaneMode("git");
    syncWorkspaceNavigation();
    persistUiStateSoon();
  }

  workspaceActions.forEach((tab) => {
    tab.addEventListener("click", () => setWorkspace(tab.dataset.workspaceAction));
  });

  compactLayout.addEventListener("change", (event) => {
    if (event.matches && !wasCompactLayout) activeWorkspace = "draft";
    wasCompactLayout = event.matches;
    syncWorkspaceNavigation();
  });
  touchInput.addEventListener("change", syncWorkspaceNavigation);

  syncWorkspaceNavigation();

  function setStatus(msg, level = "") {
    if (statusClearTimer !== null) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }
    statusMessage = (msg || "").toLowerCase();
    statusLevel = statusMessage ? level : "";
    refreshStatusLeft();
    if (EPHEMERAL_STATUS_MESSAGES.has(statusMessage) || statusMessage.startsWith("syncing to ")) {
      statusClearTimer = setTimeout(() => {
        statusClearTimer = null;
        setStatus("");
      }, 5000);
    }
  }

  function countStats(html) {
    const plain = htmlToPlainText(html || "<p></p>");
    return countStatsText(plain);
  }

  function countStatsText(raw) {
    const trimmed = raw.trim();
    const chars = raw.replace(/[\r\n\t]/g, "").length;
    const words = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
    let sentences = 0;
    let paragraphs = 0;
    if (trimmed) {
      paragraphs = trimmed.split(/[\r\n\t]+/).filter((p) => p.trim()).length || 1;
      sentences = trimmed.split(/(?<=[.!?])\s+|[\r\n\t]+/).filter((s) => s.trim()).length;
    }
    return { words, chars, sentences, paragraphs };
  }

  function pluralize(n, singular) {
    return `${n} ${singular}${n === 1 ? "" : "s"}`;
  }

  function selectionStats() {
    if (!tipTap || tipTap.state.selection.empty) return null;
    const { from, to } = tipTap.state.selection;
    const selected = tipTap.state.doc.slice(from, to).content;
    const raw = docToPlainText({ type: "doc", content: selected }).replace(/\u00a0/g, " ");
    return countStatsText(raw);
  }

  function formatStat(selected, total, singular) {
    const prefix = selected == null ? "" : `${selected}/`;
    return `${prefix}${pluralize(total, singular)}`;
  }

  function statusSpan(text, cls) {
    const el = document.createElement("span");
    if (cls) el.className = cls;
    el.textContent = text;
    return el;
  }

  function appendStatusParts(parent, parts) {
    parts.forEach((part, i) => {
      if (i > 0) parent.append(" · ");
      parent.append(part);
    });
  }

  /** Resolve conflict HTML to one side (ours = base branch, theirs = incoming/dirty). */
  function htmlTakingSide(sourceHtml, side) {
    const takeTheirs = side === "theirs";
    let html = resolveBlockStateConflicts(sourceHtml || "<p></p>", side);
  
    // 1. Resolve inline text conflicts
    const segments = parseConflictSegments(html);
    if (segments) {
      const parts = [];
      for (const seg of segments) {
        if (seg.type === "text") parts.push(seg.text);
        else parts.push(takeTheirs ? seg.theirs : seg.ours);
      }
      html = parts.join("");
    }

    html = resolveAllTableConflicts(html, side);
    html = resolveAllListConflicts(html, side);
  
    // 2. DOM-based resolution for alignments, tables, and lists
    const doc = new DOMParser().parseFromString(
      `<div id="__kindred_root">${html}</div>`,
      "text/html"
    );
    const root = doc.getElementById("__kindred_root");
    if (!root) return html || "<p></p>";
  
    const alignAttr = takeTheirs ? "data-kindred-align-theirs" : "data-kindred-align-ours";
    const tableAttr = takeTheirs ? "data-kindred-table-theirs" : "data-kindred-table-ours";
    const listAttr  = takeTheirs ? "data-kindred-list-theirs"  : "data-kindred-list-ours";
  
    // Resolve paragraph alignments
    root.querySelectorAll("[data-kindred-align-ours]").forEach((el) => {
      const align = el.getAttribute(alignAttr) || "left";
      el.style.textAlign = align;
      el.removeAttribute("data-kindred-align-ours");
      el.removeAttribute("data-kindred-align-theirs");
      el.removeAttribute("data-kindred-align-label-ours");
      el.removeAttribute("data-kindred-align-label-theirs");
    });
  
    // Resolve table conflicts
    root.querySelectorAll("[data-kindred-table-ours]").forEach((el) => {
      const chosen = el.getAttribute(tableAttr);
      if (chosen && chosen.trim()) {
        const wrap = doc.createElement("div");
        wrap.innerHTML = chosen;
        const replacement = wrap.firstElementChild;
        if (replacement) {
          el.replaceWith(doc.importNode(replacement, true));
          return;
        }
      }
      // If the chosen side is empty (e.g. table deleted on this side), remove it
      el.remove();
    });
  
    // Resolve list conflicts
    root.querySelectorAll("[data-kindred-list-ours]").forEach((el) => {
      const chosen = el.getAttribute(listAttr);
      if (chosen && chosen.trim()) {
        const wrap = doc.createElement("div");
        wrap.innerHTML = chosen;
        const replacement = wrap.firstElementChild;
        if (replacement) {
          el.replaceWith(doc.importNode(replacement, true));
          return;
        }
      }
      // If the chosen side is empty (e.g. list deleted on this side), remove it
      el.remove();
    });
  
    return root.innerHTML || "<p></p>";
  }

  function htmlTakingOurs(sourceHtml) {
    return htmlTakingSide(sourceHtml, "ours");
  }

  function htmlTakingTheirs(sourceHtml) {
    return htmlTakingSide(sourceHtml, "theirs");
  }

  /** Keep auto-title/counts on WT body; skip while viewing history. */
  function syncDirtyBodyFromCurrent() {
    if (isViewingHistory()) return;
    let html = currentHtml || "<p></p>";
    if (unresolvedMergeConflictCount(html) > 0) {
      // Dirty review → working tree (theirs). Live merge → base branch (ours).
      html = dirtyReviewing ? htmlTakingTheirs(html) : htmlTakingOurs(html);
      dirtyHtml = html;
      dirtyText = store ? store.htmlToPlain(html) : stripHtml(html);
      return;
    }
    dirtyHtml = html;
    dirtyText = currentText || (store ? store.htmlToPlain(html) : stripHtml(html));
  }

  function refreshStatusLeft() {
    const stats = isViewingHistory()
      ? countStats(currentHtml)
      : countStatsText(dirtyText);
    const { words, chars, sentences, paragraphs } = stats;
    const selected = selectionStats();
    const counts = [
      formatStat(selected?.words, words, "word"),
      formatStat(selected?.chars, chars, "char"),
      formatStat(selected?.sentences, sentences, "sent"),
      formatStat(selected?.paragraphs, paragraphs, "para"),
    ].join(" · ");

    const statusParts = [];
    if (isViewingHistory()) {
      statusParts.push(statusSpan("viewing old commit", "status-warn"));
    }
    if (googleDocsSyncPaused) {
      statusParts.push(statusSpan(GOOGLE_DOCS_PAUSED_STATUS, "status-warn"));
    }
    if (statusMessage) {
      const cls =
        statusLevel === "danger"
          ? "status-danger"
          : statusLevel === "warn" || hasConflict
            ? "status-warn"
            : "status-progress";
      statusParts.push(statusSpan(statusMessage, cls));
    }

    statusEl.replaceChildren();
    statusEl.append(counts);
    if (statusParts.length) {
      statusEl.append("\u2003|\u2003");
      appendStatusParts(statusEl, statusParts);
    }
  }

  function formatCost(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return "$0.0000";
    return `$${v.toFixed(4)}`;
  }

  function updateMeta() {
    if (activeDraftId) {
      const statusParts = [];
      if (currentBranchName) {
        if (isActiveMerge({ pendingMerge })) {
          const conflicts = unresolvedMergeConflictCount(currentHtml);
          statusParts.push(
            `${currentBranchName} · ${pluralize(conflicts, "conflict")}`
          );
        } else {
          const { additions, deletions } = workingTreeChangeCounts();
          statusParts.push(`${currentBranchName} · +${additions} -${deletions}`);
        }
      }
      metaEl.textContent = `${statusParts.join(" · ")}\u2003|\u2003${activeModel} · ${formatCost(draftCost)}`;
    }
    else {
      metaEl.textContent = "";
    }
  }

  function renderMarkdown(text) {
    const input = text || "";
    if (!input) return "";
    try {
      return DOMPurify.sanitize(markdownWasm.parse(input));
    } catch (error) {
      console.error("kindred: failed to render chat Markdown", error);
      return `<pre class="chat-markdown-error">${escapeHtml(input)}</pre>`;
    }
  }

  function formatDraftTime(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function draftTitle(draft) {
    if (draft.title) return draft.title;
    if (!draft.text) return "Untitled draft";
    return store.titleFromText(draft.text || "");
  }

  function activeDraftDisplayTitle() {
    if (!activeDraftId) return "";
    const draft = findDraft(activeDraftId);
    if (draft?.customTitle) return draftTitle(draft);
    return (
      store.titleFromText(dirtyText || dirtyHtml || "") ||
      (draft ? draftTitle(draft) : "")
    );
  }

  function isHeaderRenaming() {
    return (
      !!renamingDraftId &&
      renameSource === "header" &&
      renamingDraftId === activeDraftId
    );
  }

  function syncHeaderTitle() {
    const title = activeDraftDisplayTitle();
    document.title = title ? `${title} | kindred` : "kindred";
    if (!draftHeaderTitleEl || !draftHeaderTitleInput) return;
    if (isHeaderRenaming()) return;
    draftHeaderTitleInput.hidden = true;
    if (!activeDraftId) {
      draftHeaderTitleEl.textContent = "";
      draftHeaderTitleEl.hidden = true;
      draftHeaderTitleEl.removeAttribute("title");
      if (draftHeaderSep) draftHeaderSep.hidden = true;
      return;
    }
    draftHeaderTitleEl.textContent = title;
    draftHeaderTitleEl.hidden = !title;
    draftHeaderTitleEl.title = title ? "Rename draft" : "";
    if (draftHeaderSep) draftHeaderSep.hidden = !title;
  }

  function startHeaderRename() {
    if (!activeDraftId || !draftHeaderTitleEl || !draftHeaderTitleInput) return;
    if (isViewingHistory()) return;
    renamingDraftId = activeDraftId;
    renameSource = "header";
    const title = activeDraftDisplayTitle();
    draftHeaderTitleEl.hidden = true;
    if (draftHeaderSep) draftHeaderSep.hidden = false;
    draftHeaderTitleInput.hidden = false;
    draftHeaderTitleInput.value = title;
    draftHeaderTitleInput.focus();
    draftHeaderTitleInput.select();
  }

  function findDraft(id) {
    return drafts.find((d) => d.id === id) || null;
  }

  async function refreshDraftList() {
    const generation = ++draftListGeneration;
    drafts = await store.listDrafts();
    const loadedFolderState = await store.readFolderState();
    if (generation !== draftListGeneration) return;
    folderState = loadedFolderState;
    if (!folderFilterValid(draftFolderFilter)) {
      console.warn(`kindred: folder filter "${draftFolderFilter}" no longer exists; showing all drafts`);
      draftFolderFilter = "";
      localStorage.removeItem(folderFilterStorageKey);
    }
    syncHeaderTitle();
    // Avoid remounting the rename input (focusout would commit after one key).
    if (!isListRenaming()) renderDraftList();
    void hydrateDraftList(generation, drafts);
  }

  async function hydrateDraftList(generation, summaries) {
    const hydrated = await Promise.all(
      summaries.map(async (summary) => {
        try {
          return await store.hydrateDraftSummary(summary);
        } catch (err) {
          console.warn("kindred: could not hydrate draft", summary.id, err);
          return summary;
        }
      })
    );
    if (generation !== draftListGeneration) return;
    const byId = new Map(hydrated.filter(Boolean).map((draft) => [draft.id, draft]));
    drafts = drafts.map((draft) => byId.get(draft.id) || draft);
    syncHeaderTitle();
    if (!isListRenaming()) renderDraftList();
  }

  function isListRenaming() {
    return !!renamingDraftId;
  }

  function uiStateSnapshot() {
    const { from, to } = tipTap?.state?.selection || { from: 0, to: 0 };
    return {
      toolbar: toolbarController?.getState?.() || {},
      view: {
        paneMode,
        activeWorkspace,
        dirtyViewMode,
        viewingOid,
        editorScrollTop: editor?.scrollTop || 0,
        selection: { from, to },
      },
    };
  }

  async function persistUiStateNow() {
    if (!activeDraftId || !store) return;
    try {
      await store.saveUiState(activeDraftId, uiStateSnapshot());
    } catch (err) {
      console.warn("failed to save ui state", err);
    }
  }

  function persistUiStateSoon() {
    if (!activeDraftId || !store) return;
    if (uiSaveTimer != null) clearTimeout(uiSaveTimer);
    uiSaveTimer = setTimeout(() => {
      uiSaveTimer = null;
      void persistUiStateNow();
    }, UI_STATE_DEBOUNCE_MS);
  }

  async function flushUiStateTimer() {
    if (uiSaveTimer != null) {
      clearTimeout(uiSaveTimer);
      uiSaveTimer = null;
      await persistUiStateNow();
    }
  }

  function restoreEditorChrome(view = {}) {
    requestAnimationFrame(() => {
      if (tipTap && view.selection && typeof view.selection.from === "number") {
        const size = tipTap.state.doc.content.size;
        const from = Math.min(Math.max(0, view.selection.from), size);
        const to = Math.min(Math.max(from, Number(view.selection.to) || from), size);
        tipTap.commands.setTextSelection({ from, to });
      }
      const scrollTop = Number(view.editorScrollTop);
      if (editor && Number.isFinite(scrollTop) && scrollTop >= 0) {
        editor.scrollTop = scrollTop;
      }
    });
  }

  async function applySavedUiState(ui, { hasConflict = false } = {}) {
    if (!ui) return;
    toolbarController?.applyState?.(ui.toolbar);

    if (compactLayout.matches) {
      const ws = ui.view?.activeWorkspace;
      if (ws === "draft" || ws === "chat" || ws === "history") {
        setWorkspace(ws);
      } else {
        setPaneMode(hasConflict ? "git" : ui.view?.paneMode === "git" ? "git" : "chat");
      }
    } else if (hasConflict || ui.view?.paneMode === "git") {
      setPaneMode("git");
    } else if (ui.view?.paneMode === "chat") {
      setPaneMode("chat");
    }

    if (!viewingOid && ui.view?.dirtyViewMode === "Diff") {
      await setDirtyEditView("Diff");
    }

    restoreEditorChrome(ui.view);
  }

  function snapshotState() {
    return {
      html: currentHtml,
      text: currentHtml,
      hasConflict,
      pendingMerge,
      activeBranch: currentBranchName,
    };
  }

  function chatsState() {
    return { activeChatId, chats: chatRecords, totalCost: draftCost };
  }

  async function persistChatsNow() {
    if (!activeDraftId || !store) return;
    try {
      await store.saveChats(activeDraftId, chatsState());
    } catch (err) {
      console.warn("kindred: failed to save chats", err);
    }
  }

  async function loadChatsForDraft(id) {
    if (!id || !store) {
      chatRecords = [];
      activeChatId = null;
      chatView = "list";
      draftCost = 0;
      return;
    }
    try {
      const state = await store.readChats(id);
      chatRecords = state.chats || [];
      activeChatId = state.activeChatId || null;
      draftCost = Number(state.totalCost) || 0;
      chatView = activeChatId ? "thread" : "list";
      if (activeChatId && !chatRecords.some((c) => c.id === activeChatId)) {
        activeChatId = null;
        chatView = "list";
      }
    } catch (err) {
      console.warn("kindred: failed to load chats", err);
      chatRecords = [];
      activeChatId = null;
      draftCost = 0;
      chatView = "list";
    }
  }

  function clearChatState() {
    chatRecords = [];
    activeChatId = null;
    chatView = "list";
    chatBusy = false;
    composerDraft = "";
    renamingChatId = null;
    clearChatEdit();
    draftCost = 0;
  }

  function activeChat() {
    if (!activeChatId) return null;
    return chatRecords.find((c) => c.id === activeChatId) || null;
  }

  async function focusOrStartChat() {
    if (!activeDraftId) return;
  
    if (paneMode !== "chat") {
      setPaneMode("chat");
    }
  
    if (chatView === "thread" && activeChatId) {
      if (!chatInput.disabled) {
        chatInput.focus();
      }
    } else {
      await createChat();
    }
  }

  async function persistActiveDraftNow() {
    if (!activeDraftId || isViewingHistory()) return;
    try {
      await store.saveWorkingTree(activeDraftId, snapshotState());
      await refreshDraftList();
      await refreshWorkingDirty();
    } catch (err) {
      console.warn("kindred: failed to save draft", err);
    }
  }

  function persistActiveDraftSoon() {
    if (!activeDraftId || isViewingHistory()) return;
    if (saveTimer != null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persistActiveDraftNow();
    }, SAVE_DEBOUNCE_MS);
  }

  async function flushSaveTimer() {
    if (saveTimer != null) {
      clearTimeout(saveTimer);
      saveTimer = null;
      await persistActiveDraftNow();
    }
  }

  async function createDraft(text) {
    const html =
      tipTap && !(hasConflict || unresolvedMergeConflictCount(currentHtml) > 0)
        ? getHtml(tipTap)
        : currentHtml || plainToHtml(text || "");
    const draft = await store.createDraft({ html, text: html });
    activeDraftId = draft.id;
    syncBrowserRoute(draft.id);
    syncWorkspaceNavigation();
    commits = [];
    activeCommitIndex = -1;
    viewingOid = null;
    headOid = null;
    headPlain = "";
    headHtml = "";
    currentBranchName = "main";
    branches = ["main"];
    hasConflict = false;
    pendingMerge = null;
    dirtyViewMode = "Text";
    dirtyReviewing = false;
    workingDirty = Boolean(text || "");
    paneMode = "chat";
    clearChatState();
    await refreshDraftList();
    await persistUiStateNow();
    return draft;
  }

  async function ensureDraftForText(text) {
    if (activeDraftId) {
      persistActiveDraftSoon();
      return findDraft(activeDraftId);
    }
    if (!(text || "").length) return null;
    if (pendingDraftCreation) {
      const draft = await pendingDraftCreation;
      persistActiveDraftSoon();
      return draft;
    }
    pendingDraftCreation = (async () => {
      await storeReady;
      const draft = await createDraft(text);
      syncRightPane({ stickChatBottom: true });
      updateCommitBtn();
      return draft;
    })();
    try {
      return await pendingDraftCreation;
    } finally {
      pendingDraftCreation = null;
    }
  }

  async function refreshCommits() {
    if (!activeDraftId) {
      commits = [];
      activeCommitIndex = -1;
      headOid = null;
      headPlain = "";
      headHtml = "";
      refreshStatusLeft();
      return;
    }
    currentBranchName = await store.currentBranch(activeDraftId);
    branches = await store.listBranches(activeDraftId);
    await refreshGoogleDocsTarget();
    commits = await store.listCommits(activeDraftId, currentBranchName);
    headOid = commits.length ? commits[commits.length - 1].oid : null;
    if (viewingOid) {
      const idx = commits.findIndex((c) => c.oid === viewingOid);
      activeCommitIndex = idx >= 0 ? idx : commits.length - 1;
      if (idx < 0) viewingOid = null;
    } else if (commits.length) {
      activeCommitIndex = commits.length - 1;
    } else {
      activeCommitIndex = -1;
    }
    await refreshHeadPlain();
    refreshStatusLeft();
    updateMeta();
  }

  function syncChatHeader() {
    const showChatChrome = !!(activeDraftId && paneMode === "chat");
    const inList = showChatChrome && chatView === "list";
    const inThread = showChatChrome && chatView === "thread";
    if (chatBackBtn) {
      chatBackBtn.hidden = !inThread;
      chatBackBtn.textContent = "All";
    }
    if (chatHeading) chatHeading.hidden = true;
    if (newChatBtn) {
      newChatBtn.hidden = !showChatChrome;
      newChatBtn.textContent = "New";
      newChatBtn.classList.toggle("btn-primary", inList);
      newChatBtn.classList.toggle("btn-tertiary", !inList);
    }
  }

  function setDraftListHidden(hidden) {
    draftListEl.hidden = hidden;
    draftViewControls.hidden = hidden;
    syncFolderEditDone();
    if (hidden) {
      closeMoveMenu();
      setFolderMenuOpen(false);
    }
  }

  function showHomePane() {
    paneMode = "chat";
    paneModeCluster.hidden = true;
    if (chatHeading) chatHeading.hidden = true;
    if (newChatBtn) newChatBtn.hidden = true;
    if (chatBackBtn) chatBackBtn.hidden = true;
    feedbackEl.hidden = true;
    if (chatListEl) chatListEl.hidden = true;
    chatComposer.hidden = true;
    gitPane.hidden = true;
    setDraftListHidden(false);
    commitBtn.hidden = true;
    importBtn.hidden = true;
    exportControls.hidden = true;
    transferControls.hidden = true;
    setTransferMenuOpen(false);
    setExportMenuOpen(false);
    renderDraftList();
    syncPaneModeTabs();
  }

  function showGitPane() {
    setDraftListHidden(true);
    if (chatHeading) chatHeading.hidden = true;
    if (newChatBtn) newChatBtn.hidden = true;
    if (chatBackBtn) chatBackBtn.hidden = true;
    feedbackEl.hidden = true;
    if (chatListEl) chatListEl.hidden = true;
    chatComposer.hidden = true;
    paneModeCluster.hidden = false;
    gitPane.hidden = false;
    syncPaneModeTabs();
    renderGitPane();
    updateCommitBtn();
  }

  function showChatPane({ stickBottom = false } = {}) {
    setDraftListHidden(true);
    paneModeCluster.hidden = false;
    gitPane.hidden = true;
    syncPaneModeTabs();
    syncChatHeader();
    if (chatView === "list") {
      feedbackEl.hidden = true;
      if (chatListEl) {
        chatListEl.hidden = false;
        renderChatList();
      }
      chatComposer.hidden = !isEmptyChatList();
      syncChatComposer();
    } else {
      if (chatListEl) chatListEl.hidden = true;
      feedbackEl.hidden = false;
      chatComposer.hidden = false;
      renderChatThread({ stickBottom });
      syncChatComposer();
    }
    updateCommitBtn();
  }

  function syncRightPane({ stickChatBottom = false } = {}) {
    if (!activeDraftId) showHomePane();
    else if (paneMode === "git") showGitPane();
    else showChatPane({ stickBottom: stickChatBottom });
  }

  function draftActionButtonHtml(action, label, text, extraClass = "btn btn-tertiary") {
    const popup = action.startsWith("move") ? ` aria-haspopup="menu"` : "";
    return `<button type="button" class="${extraClass}" data-action="${action}"${popup} title="${label}" aria-label="${label}">${text}</button>`;
  }

  function draftRowHtml(d, { showPath = false } = {}) {
    const active = d.id === activeDraftId ? " active" : "";
    const title = escapeHtml(draftTitle(d));
    const renaming = renamingDraftId === d.id && renameSource === "list";
    const titleHtml = renaming
      ? `<input class="draft-item-title-input" data-action="rename-input" value="${title}" aria-label="Draft title" />`
      : `<span class="draft-item-title">${title}</span>`;
    const path = showPath ? draftFolderName(folderState, d.id) : "";
    const pathHtml = path ? ` · ${escapeHtml(path)}` : "";
    return (
      `<div class="draft-item${active}" role="listitem" tabindex="-1" data-id="${escapeHtml(d.id)}">` +
      `<div class="draft-item-body" data-action="open">` +
      titleHtml +
      `<span class="draft-item-meta">${escapeHtml(formatDraftTime(d.updatedAt))}${pathHtml}</span>` +
      `</div>` +
      `<div class="draft-item-actions">` +
      draftActionButtonHtml("move", "Move to folder", "Move") +
      draftActionButtonHtml("delete", "Delete draft", "×", "draft-item-delete") +
      `</div></div>`
    );
  }

  function draftListEmptyHtml(message) {
    return `<p class="draft-list-empty">${message}</p>`;
  }

  function folderFilterValid(filter) {
    return !filter || filter === UNFILED_FILTER || folderState.folders.some((f) => f.id === filter);
  }

  function folderFilterLabel(filter) {
    if (!filter) return "All drafts";
    if (filter === UNFILED_FILTER) return "Unfiled";
    return folderState.folders.find((f) => f.id === filter)?.name ?? "All drafts";
  }

  function draftListHtml() {
    if (!drafts.length) return draftListEmptyHtml("No drafts yet. Type or paste on the left to create one.");
    const filter = draftFolderFilter;
    const shown = filterDraftsByFolder(folderState, drafts, filter);
    if (!shown.length) return draftListEmptyHtml("No drafts in this folder.");
    return shown.map((d) => draftRowHtml(d, { showPath: !filter })).join("");
  }

  function renderFolderMenu() {
    const item = (value, label) =>
      `<button type="button" role="menuitemradio" aria-checked="${value === draftFolderFilter}" data-filter="${escapeHtml(value)}">${escapeHtml(label)}</button>`;
    const folderItems = folderState.folders.map((f) => item(f.id, f.name)).join("");
    draftFolderMenu.innerHTML =
      item("", "All drafts") +
      (folderItems ? `<hr>${folderItems}` : "") +
      `<hr>${item(UNFILED_FILTER, "Unfiled")}` +
      `<hr><button type="button" role="menuitem" class="folder-edit-btn" data-action="edit-folders">Edit folders</button>`;
  }

  function renderDraftRows() {
    draftFolderLabel.textContent = editingFolders ? "Edit folders" : folderFilterLabel(draftFolderFilter);
    draftListEl.innerHTML = editingFolders ? folderEditHtml() : draftListHtml();
    if (editingFolders) {
      const input = focusFolderNameId && draftListEl.querySelector(`[data-folder-id="${CSS.escape(focusFolderNameId)}"] input`);
      focusFolderNameId = "";
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }
    if (!renamingDraftId || renameSource !== "list") return;
    const renameInput = draftListEl.querySelector(
      `.draft-item[data-id="${CSS.escape(renamingDraftId)}"] .draft-item-title-input`
    );
    if (renameInput) {
      renameInput.focus();
      renameInput.select();
    }
  }

  function syncFolderMenuChecked() {
    for (const item of draftFolderMenu.querySelectorAll("[data-filter]")) {
      item.setAttribute("aria-checked", String(item.dataset.filter === draftFolderFilter));
    }
  }

  function renderDraftList() {
    renderFolderMenu();
    renderDraftRows();
  }

  function focusDraftItem(item) {
    if (!item) return false;
    item.focus();
    return true;
  }

  function moveDraftListFocus(item, offset) {
    const items = [...draftListEl.querySelectorAll(DRAFT_ROW_SELECTOR)];
    const index = items.indexOf(item);
    if (index < 0 || !items.length) return false;
    return focusDraftItem(items[(index + offset + items.length) % items.length]);
  }

  function startDraftListRename(item) {
    if (!item) return false;
    renamingDraftId = item.dataset.id;
    renameSource = "list";
    if (draftHeaderTitleInput) draftHeaderTitleInput.hidden = true;
    syncHeaderTitle();
    renderDraftList();
    return true;
  }

  async function updateFolders(change, summary) {
    const previous = folderState;
    try {
      folderState = change(previous);
      await store.saveFolderState(folderState);
    } catch (err) {
      folderState = previous;
      console.error("kindred: folder update failed", summary, err);
      setStatus(String(err.message || err), "danger");
    }
    renderDraftList();
  }

  async function autoFileDraft(draftId, draft) {
    const folders = folderOptions(folderState);
    if (!folders.length || folderState.assignments[draftId]) return;
    try {
      const folderId = await suggestFolderWithJev(draft, folders);
      if (!folderId) return;
      if (folderState.assignments[draftId] || !folderState.folders.some((f) => f.id === folderId)) return;
      await updateFolders(
        (state) => assignDraft(state, draftId, folderId),
        `auto-filed ${draftId} into "${folderState.folders.find((f) => f.id === folderId).name}"`
      );
    } catch (err) {
      console.warn("kindred: auto-file failed; draft stays unfiled", err);
    }
  }

  async function moveDraftToFolder(id, folderId) {
    await updateFolders(
      (state) => assignDraft(state, id, folderId),
      `moved draft ${id} to ${folderId || "unfiled"}`
    );
  }

  function folderDraftCount(folderId) {
    return Object.values(folderState.assignments).filter((assigned) => assigned === folderId).length;
  }

  function folderEditHtml() {
    const rows = [];
    const picked = folderState.folders.findIndex((f) => f.id === placingFolderId);
    const slotHtml = (beforeId) =>
      `<button type="button" class="folder-slot" tabindex="-1" data-action="place-folder" data-before-id="${escapeHtml(beforeId)}" aria-label="Place folder here"></button>`;
    folderState.folders.forEach((folder, index) => {
      if (picked >= 0 && index !== picked && index !== picked + 1) rows.push(slotHtml(folder.id));
      const armed = folder.id === armedDeleteFolderId;
      const nameHtml =
        renamingFolderId === folder.id
          ? `<input class="folder-name-input" data-folder-input value="${escapeHtml(folder.name)}" aria-label="Folder name" spellcheck="false" />`
          : `<span class="folder-name" data-action="rename-folder">${escapeHtml(folder.name)}</span>`;
      const deleteLabel = armed ? `Unfile ${folderDraftCount(folder.id)} and delete` : "Delete folder";
      rows.push(
        `<div class="folder-item${placingFolderId === folder.id ? " lifted" : ""}" role="listitem" data-folder-id="${escapeHtml(folder.id)}">` +
          nameHtml +
          `<div class="draft-item-actions">` +
          draftActionButtonHtml("move-folder", "Move folder", "Move") +
          draftActionButtonHtml("delete-folder", deleteLabel, armed ? deleteLabel : "×", "draft-item-delete") +
          `</div></div>`
      );
    });
    if (picked >= 0 && picked !== folderState.folders.length - 1) rows.push(slotHtml(""));
    if (!folderState.folders.length) rows.push(draftListEmptyHtml("No folders yet."));
    rows.push(`<button type="button" class="btn btn-tertiary folder-add" data-action="new-folder">New Folder</button>`);
    return rows.join("");
  }

  function syncFolderEditDone() {
    folderEditDoneBtn.hidden = !editingFolders || draftListEl.hidden;
  }

  function stopPlacingFolder(reason) {
    if (!placingFolderId) return;
    console.info(`kindred: stopped placing folder ${placingFolderId} (${reason})`);
    placingFolderId = "";
    stopPlacingListeners?.();
    stopPlacingListeners = null;
    renderDraftRows();
  }

  function startPlacingFolder(id) {
    stopPlacingFolder("restarted");
    placingFolderId = id;
    const onPointerDown = (e) => {
      if (!e.target.closest(".folder-slot")) stopPlacingFolder("clicked elsewhere");
    };
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      stopPlacingFolder("Escape");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    stopPlacingListeners = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
    console.info(`kindred: placing folder ${id}`);
    renderDraftRows();
  }

  function setEditingFolders(editing) {
    if (editingFolders === editing) return;
    stopPlacingFolder("editing changed");
    editingFolders = editing;
    armedDeleteFolderId = "";
    renamingFolderId = "";
    console.info(`kindred: folder editing ${editing ? "started" : "finished"} (${folderState.folders.length} folders)`);
    if (editing) {
      folderMenuSuppressed = true;
      setFolderMenuOpen(false);
      closeMoveMenu();
    }
    syncFolderEditDone();
    if (!folderFilterValid(draftFolderFilter)) setDraftFolderFilter("");
    else renderDraftRows();
  }

  async function placeFolder(beforeId) {
    const id = placingFolderId;
    stopPlacingFolder("placed");
    await updateFolders(
      (state) => reorderFolder(state, id, { beforeId: beforeId || null }),
      `placed folder ${id} before ${beforeId || "end"}`
    );
  }

  async function createFolderAndRename() {
    const id = crypto.randomUUID();
    renamingFolderId = id;
    focusFolderNameId = id;
    await updateFolders((state) => createFolder(state, { id, name: "New folder" }).state, `created folder ${id}`);
  }

  async function commitFolderRename(input) {
    const folderId = input.closest("[data-folder-id]")?.dataset.folderId;
    if (!folderId || renamingFolderId !== folderId) return;
    renamingFolderId = "";
    const name = input.value.trim();
    if (!name || name === folderState.folders.find((f) => f.id === folderId)?.name) return renderDraftRows();
    await updateFolders((state) => renameFolder(state, folderId, name), `renamed folder ${folderId}`);
  }

  async function deleteFolderWithConfirm(folderId) {
    if (folderDraftCount(folderId) && armedDeleteFolderId !== folderId) {
      armedDeleteFolderId = folderId;
      return renderDraftRows();
    }
    armedDeleteFolderId = "";
    await updateFolders((state) => deleteFolder(state, folderId), `deleted folder ${folderId}`);
    if (!folderFilterValid(draftFolderFilter)) setDraftFolderFilter("");
  }

  draftListEl.addEventListener("click", (e) => {
    if (!editingFolders) return;
    const actionEl = e.target.closest("[data-action]");
    const folderId = actionEl?.closest("[data-folder-id]")?.dataset.folderId;
    if (actionEl?.dataset.action === "new-folder") createFolderAndRename();
    else if (actionEl?.dataset.action === "place-folder") placeFolder(actionEl.dataset.beforeId);
    else if (!folderId || placingFolderId) return;
    else if (actionEl.dataset.action === "move-folder") startPlacingFolder(folderId);
    else if (actionEl.dataset.action === "delete-folder") deleteFolderWithConfirm(folderId);
    else if (actionEl.dataset.action === "rename-folder") {
      armedDeleteFolderId = "";
      renamingFolderId = folderId;
      focusFolderNameId = folderId;
      renderDraftRows();
    }
  });

  draftListEl.addEventListener("focusout", (e) => {
    const input = e.target.closest?.("[data-folder-input]");
    if (input) commitFolderRename(input);
  });

  draftListEl.addEventListener(
    "keydown",
    (e) => {
      const input = e.target.closest?.("[data-folder-input]");
      if (!input) return;
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") {
        e.stopPropagation();
        renamingFolderId = "";
        renderDraftRows();
      }
    },
    true
  );

  folderEditDoneBtn.addEventListener("click", () => setEditingFolders(false));

  function closeMoveMenu({ restoreFocus = false } = {}) {
    if (!moveMenu) return;
    const { el, anchor, dismiss } = moveMenu;
    moveMenu = null;
    dismiss();
    el.remove();
    if (restoreFocus && anchor.isConnected) anchor.focus();
  }

  function openMoveMenu({ id, anchor }) {
    closeMoveMenu();
    const currentFolderId = folderState.assignments[id] || "";
    const radio = (label, target) =>
      `<button type="button" role="menuitemradio" class="move-menu-item" aria-checked="${target === currentFolderId}" data-target="${escapeHtml(target)}">${escapeHtml(label)}</button>`;
    const el = document.createElement("div");
    el.className = "export-menu move-menu";
    el.setAttribute("role", "menu");
    el.setAttribute("aria-label", "Move draft to");
    el.innerHTML =
      (folderState.folders.length
        ? folderState.folders.map((folder) => radio(folder.name, folder.id)).join("")
        : `<button type="button" role="menuitem" class="move-menu-item" disabled>No folders yet</button>`) +
      "<hr>" +
      radio("Unfiled", "");
    document.body.append(el);

    const margin = 8;
    const overlap = 12;
    const rect = anchor.getBoundingClientRect();
    const rowRect = (anchor.closest(DRAFT_ROW_SELECTOR) || anchor).getBoundingClientRect();
    const below = rowRect.bottom - overlap;
    const fitsBelow = below + el.offsetHeight <= window.innerHeight - margin;
    el.style.left = `${Math.max(margin, Math.min(rect.right - el.offsetWidth, window.innerWidth - el.offsetWidth - margin))}px`;
    el.style.top = `${fitsBelow ? below : Math.max(margin, rowRect.top + overlap - el.offsetHeight)}px`;

    const onPointerDown = (e) => {
      if (!el.contains(e.target)) closeMoveMenu();
    };
    const onScroll = (e) => {
      if (!el.contains(e.target)) closeMoveMenu();
    };
    const onResize = () => closeMoveMenu();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    moveMenu = {
      el,
      anchor,
      dismiss: () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize);
      },
    };

    el.addEventListener("click", (e) => {
      const button = e.target.closest("[data-target]");
      if (!button) return;
      closeMoveMenu();
      void moveDraftToFolder(id, button.dataset.target || null);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMoveMenu({ restoreFocus: true });
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...el.querySelectorAll(".move-menu-item:not(:disabled)")];
      const offset = e.key === "ArrowDown" ? 1 : -1;
      items[(items.indexOf(document.activeElement) + offset + items.length) % items.length].focus();
    });
    (el.querySelector('[aria-checked="true"]') || el.querySelector(".move-menu-item")).focus();
  }

  function applyRevisionToEditor({ syncGoogleDocs = false, source = "applyRevisionToEditor" } = {}) {
    debugEvent("app", "applyRevisionToEditor:start", { currentHtml, syncGoogleDocs, source });
    suppressEditorUpdate = !syncGoogleDocs;
    rendering = true;
    try {
      const hasMarkers = conflictMarkerCount(currentHtml) > 0;
      const unresolved =
        hasMarkers || htmlHasAlignConflict(currentHtml) || htmlHasTableConflict(currentHtml) || htmlHasListConflict(currentHtml);
      // Drop stale conflict widgets before setContent so index-0 is not rebound to old sides.
      if (tipTap) {
        refreshOverlay(tipTap, {
          baseline: "",
          currentPlain: "",
          highlight: null,
          markedHtml: "",
          imageDiffs: null,
        });
      }
      if (unresolved) {
        hasConflict = true;
        if (hasMarkers) {
          setHtml(tipTap, conflictDisplayHtml(currentHtml), { emitUpdate: false, source: "applyRevisionToEditor:conflict" });
        } else {
          setHtml(tipTap, currentHtml || "<p></p>", { emitUpdate: false, source: "applyRevisionToEditor" });
        }
      } else {
        setHtml(tipTap, currentHtml || "<p></p>", { emitUpdate: syncGoogleDocs, source });
      }
      currentText = getPlain(tipTap);
      void store.hydrateImageElements(activeDraftId, editor, viewingOid);
      syncOverlayFromState();
    } finally {
      rendering = false;
      suppressEditorUpdate = false;
      debugEvent("app", "applyRevisionToEditor:end", {
        currentHtml,
        currentText,
        editor: summarizeEditor(tipTap),
      });
    }
  }

  function loadSnapshotState(snap, {
    historical = false,
    historyBaseline = undefined,
    historyBaselineHtml = undefined,
    syncGoogleDocs = false,
    source = "loadSnapshotState",
  } = {}) {
    // Past commits / tip-after-commit: diff against previous commit when provided.
    baseline = historyBaseline !== undefined ? historyBaseline : "";
    baselineHtml = historyBaselineHtml !== undefined ? historyBaselineHtml : "";
    currentHtml = snap.html || snap.text || "";
    if (!currentHtml) currentHtml = "<p></p>";
    currentText = ""; // filled by applyRevisionToEditor via getPlain
    if (historical) {
      // Merge bookkeeping is working-tree only; never adopt it from old commits.
      hasConflict = false;
      pendingMerge = null;
      dirtyReviewing = false;
    } else {
      hasConflict =
        !!snap.hasConflict || unresolvedMergeConflictCount(currentHtml) > 0;
      pendingMerge = snap.pendingMerge || null;
      dirtyReviewing = hasConflict && !pendingMerge;
    }
    clearHistory();
    applyRevisionToEditor({ syncGoogleDocs, source });
    if (!historical) syncDirtyBodyFromCurrent();
    setEditorEditable(!historical);
    updateMeta();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    syncRightPane();
  }

  function clearEditorForHome({ text = "" } = {}) {
    baseline = "";
    baselineHtml = "";
    currentHtml = text ? plainToHtml(text) : "<p></p>";
    currentText = "";
    commits = [];
    activeCommitIndex = -1;
    viewingOid = null;
    headOid = null;
    headPlain = "";
    headHtml = "";
    currentBranchName = "main";
    branches = [];
    hasConflict = false;
    pendingMerge = null;
    dirtyViewMode = "Text";
    dirtyReviewing = false;
    workingDirty = false;
    renamingGit = null;
    suppressEditorUpdate = true;
    rendering = true;
    try {
      setHtml(tipTap, currentHtml, { emitUpdate: false, source: "clearEditorForHome" });
      currentText = getPlain(tipTap);
      syncOverlayFromState();
    } finally {
      rendering = false;
      suppressEditorUpdate = false;
    }
    syncDirtyBodyFromCurrent();
    setEditorEditable(true);
    toolbarController?.applyState?.({ formatLock: false, lockedMarks: null });
    if (editor) editor.scrollTop = 0;
    if (tipTap) {
      const pos = Math.min(1, tipTap.state.doc.content.size);
      tipTap.commands.setTextSelection({ from: pos, to: pos });
    }
    updateMeta();
    setStatus("");
    refreshStatusLeft();
    updateCommitBtn();
  }

  function resetEditorState({ text = "", keepHistory = false } = {}) {
    clearEditorForHome({ text });
    clearChatState();
    draftCost = 0;
    if (!keepHistory) clearHistory();
    syncRightPane();
  }

  function draftIdFromBrowserRoute() {
    const match = window.location.pathname.match(/^\/drafts\/([^/]+)\/?$/);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }

  function syncBrowserRoute(draftId, { replace = false } = {}) {
    const pathname = draftId ? `/drafts/${encodeURIComponent(draftId)}` : "/";
    if (window.location.pathname === pathname) return;
    window.history[replace ? "replaceState" : "pushState"](
      { draftId: draftId || null },
      "",
      `${pathname}${window.location.search}${window.location.hash}`
    );
  }

  function queueBrowserRouteNavigation(navigate) {
    browserRouteNavigation = browserRouteNavigation
      .then(navigate)
      .catch((err) => {
        console.error("kindred: browser navigation failed", err);
        setStatus(String(err.message || err), "danger");
      });
    return browserRouteNavigation;
  }

  async function enterDraftsHome({ history = "push" } = {}) {
    await flushSaveTimer();
    await flushUiStateTimer();
    activeDraftId = null;
    await refreshGoogleDocsTarget();
    paneMode = "chat";
    activeWorkspace = "draft";
    resetEditorState({ text: "" });
    syncWorkspaceNavigation();
    syncHeaderTitle();
    if (history !== "none") syncBrowserRoute(null, { replace: history === "replace" });
    tipTap?.commands.focus();
  }

  async function openDraft(id, { history = "push" } = {}) {
    if (openingDraftId) return false;
    openingDraftId = id;
    activeWorkspace = "draft";
    syncWorkspaceNavigation();
    try {
      await flushSaveTimer();
      await flushUiStateTimer();
      const draft = findDraft(id) || (await store.readWorkingFiles(id));
      if (!draft) return false;
      const ui = await store.readUiState(id);
      activeDraftId = id;
      viewingOid = null;
      renamingGit = null;
      paneMode = "chat";
      const wt = await store.readWorkingFiles(id);
      hasConflict = !!wt.hasConflict;
      pendingMerge = wt.pendingMerge || null;
      if (compactLayout.matches && hasConflict) activeWorkspace = "history";
      syncWorkspaceNavigation();
      await refreshCommits();
      await loadChatsForDraft(id);

      const savedOid = ui.view?.viewingOid;
      const restoreCommit = savedOid && commits.some((c) => c.oid === savedOid);
      if (restoreCommit) {
        await viewCommitOid(savedOid);
      } else {
        loadSnapshotState(wt, { historical: false });
        if (commits.length) activeCommitIndex = commits.length - 1;
      }

      await applySavedUiState(ui, { hasConflict });
      await refreshDraftList();
      if (paneMode === "git") renderGitPane();
      await refreshWorkingDirty();
      if (history !== "none") syncBrowserRoute(id, { replace: history === "replace" });
      return true;
    } finally {
      openingDraftId = null;
    }
  }

  async function applyBrowserRoute() {
    const draftId = draftIdFromBrowserRoute();
    if (draftId && findDraft(draftId)) {
      await openDraft(draftId, { history: "none" });
      return;
    }
    if (activeDraftId) await enterDraftsHome({ history: "none" });
    if (window.location.pathname !== "/") syncBrowserRoute(null, { replace: true });
  }

  async function deleteDraft(id) {
    let summary = findDraft(id);
    if (summary && !Number.isInteger(summary.commitCount)) {
      try {
        summary = await store.hydrateDraftSummary(summary);
        drafts = drafts.map((draft) => (draft.id === id ? summary : draft));
      } catch (err) {
        console.warn("kindred: could not check draft history", id, err);
      }
    }
    if (summary && summary.commitCount > 0) {
      const ok = window.confirm("Delete this draft and its commit history?");
      if (!ok) return;
    }
    await flushSaveTimer();
    await flushUiStateTimer();
    await store.deleteDraft(id);
    if (activeDraftId === id) {
      activeDraftId = null;
      syncBrowserRoute(null, { replace: true });
      activeWorkspace = "draft";
      resetEditorState({ text: "" });
      syncWorkspaceNavigation();
    }
    await refreshDraftList();
  }

  async function finishRename(id, value, { cancel = false } = {}) {
    if (renamingDraftId !== id) return;
    renamingDraftId = null;
    renameSource = null;
    if (!cancel) {
      try {
        await store.renameDraft(id, value);
      } catch (err) {
        setStatus(String(err.message || err), "danger");
      }
    }
    await refreshDraftList();
    if (id === activeDraftId) focusEditorSoon();
  }

  draftListEl.addEventListener("click", (e) => {
    const actionEl = e.target.closest("[data-action]");
    const action = actionEl?.dataset.action;
    if (action === "rename-input") return;
    const item = e.target.closest(".draft-item");
    if (!item) return;
    const id = item.dataset.id;
    if (action === "delete") {
      e.preventDefault();
      e.stopPropagation();
      deleteDraft(id);
      return;
    }
    if (action === "move") {
      e.preventDefault();
      e.stopPropagation();
      openMoveMenu({ id, anchor: actionEl });
      return;
    }
    void queueBrowserRouteNavigation(() => openDraft(id));
  });

  const RENAME_EXCLUDED_TARGETS = ".draft-item-actions, .draft-item-title-input";
  draftListEl.addEventListener("contextmenu", (e) => {
    const item = e.target.closest(DRAFT_ROW_SELECTOR);
    if (!item) return;
    if (e.target.closest(RENAME_EXCLUDED_TARGETS)) return;
    e.preventDefault();
    startDraftListRename(item);
  });
  bindLongPress(draftListEl, (e) => {
    const item = e.target.closest(DRAFT_ROW_SELECTOR);
    if (!item || e.target.closest(RENAME_EXCLUDED_TARGETS)) return false;
    return startDraftListRename(item);
  });

  function setDraftFolderFilter(filter, { rebuildMenu = true } = {}) {
    draftFolderFilter = filter;
    if (filter) localStorage.setItem(folderFilterStorageKey, filter);
    else localStorage.removeItem(folderFilterStorageKey);
    console.info(`kindred: draft folder filter set to "${filter || "all"}"`);
    closeMoveMenu();
    if (rebuildMenu) {
      renderDraftList();
    } else {
      syncFolderMenuChecked();
      renderDraftRows();
    }
  }

  function stepDraftFolderFilter(offset) {
    if (editingFolders) return;
    const filters = ["", ...folderState.folders.map((f) => f.id), UNFILED_FILTER];
    const index = Math.max(0, filters.indexOf(draftFolderFilter));
    setDraftFolderFilter(filters[(index + offset + filters.length) % filters.length]);
  }

  const FOLDER_AIM_HOLD_MS = 300;
  const FOLDER_AIM_STALL_MS = 70;
  const FOLDER_AIM_LOOKBACK_MS = 120;
  const FOLDER_AIM_MIN_TRAVEL_PX = 4;
  const FOLDER_MENU_TRAIL_MS = 250;
  const FOLDER_MENU_FIT_MARGIN_PX = 8;
  const FOLDER_HOVER_MARGIN_PX = { title: 4, menuTop: 4, menuLeft: 24, menuRight: 12, menuBottom: 32 };
  console.info("kindred: folder menu hover aim", {
    holdMs: FOLDER_AIM_HOLD_MS,
    stallMs: FOLDER_AIM_STALL_MS,
    lookbackMs: FOLDER_AIM_LOOKBACK_MS,
  });

  const draftFolderHost = draftFolderMenu.closest(".scroll-host") || draftFolderMenu;
  let folderMenuSuppressed = false;
  let folderMenuHoverOpened = false;
  let folderMenuOpenedWith = "";
  let folderMenuTrail = [];
  let folderMenuTriangle = null;
  let pendingFolderFilter = null;
  let folderHoldTimer = null;
  let folderStallTimer = null;

  function pointInRect(point, rect) {
    return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
  }

  function pointInTriangle(p, a, b, c) {
    const side = (p1, p2, p3) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
    const d1 = side(p, a, b);
    const d2 = side(p, b, c);
    const d3 = side(p, c, a);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  }

  function clearPendingFolderFilter() {
    clearTimeout(folderHoldTimer);
    clearTimeout(folderStallTimer);
    pendingFolderFilter = null;
  }

  function commitPendingFolderFilter(reason) {
    const filter = pendingFolderFilter;
    if (filter === null) return;
    clearPendingFolderFilter();
    console.info(`kindred: folder menu switched to "${filter || "all"}" (${reason})`);
    setDraftFolderFilter(filter, { rebuildMenu: false });
  }

  /** Opens left of the title button, top-aligned and touching it; drops below the button when there is no room. */
  function placeFolderMenu() {
    const button = draftFolderBtn.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const fitsLeft = draftFolderHost.offsetWidth <= button.left - FOLDER_MENU_FIT_MARGIN_PX;
    const side = fitsLeft ? "left" : "below";
    draftFolderPicker.dataset.side = side;
    draftFolderMenu.dataset.side = side;
    const { style } = draftFolderHost;
    if (fitsLeft) {
      style.top = `${button.top}px`;
      style.left = "auto";
      style.right = `${viewportWidth - button.left}px`;
    } else {
      style.top = `${button.bottom}px`;
      style.right = "auto";
      style.left = `${Math.max(FOLDER_MENU_FIT_MARGIN_PX, button.left)}px`;
    }
  }

  /** True when the pointer is travelling toward the draft list, so it should not switch folders on the way. */
  function isAimedAtDraftList(point) {
    if (draftFolderMenu.dataset.side !== "left") return false;
    const apex = folderMenuTrail.find((p) => point.t - p.t <= FOLDER_AIM_LOOKBACK_MS) ?? point;
    const travel = Math.hypot(point.x - apex.x, point.y - apex.y);
    if (point.x <= apex.x || travel < FOLDER_AIM_MIN_TRAVEL_PX) return false;
    const edge = draftFolderHost.getBoundingClientRect().right;
    const list = draftListEl.getBoundingClientRect();
    return pointInTriangle(point, apex, { x: edge, y: list.top }, { x: edge, y: list.bottom });
  }

  function selectFolderFilterOnHover(filter, point) {
    if (isListRenaming()) return;
    if (filter === draftFolderFilter) {
      clearPendingFolderFilter();
      return;
    }
    if (filter === pendingFolderFilter) return;
    clearPendingFolderFilter();
    if (isAimedAtDraftList(point)) {
      pendingFolderFilter = filter;
      folderHoldTimer = setTimeout(() => commitPendingFolderFilter("held the full time"), FOLDER_AIM_HOLD_MS);
      console.info(`kindred: folder menu holding "${filter || "all"}": pointer is aimed at the draft list`);
      return;
    }
    setDraftFolderFilter(filter, { rebuildMenu: false });
  }

  /** The title and the menu, each grown by its hover margin, so a slightly stray pointer does not close the menu. */
  function pointInFolderHoverArea(point) {
    const m = FOLDER_HOVER_MARGIN_PX;
    const title = draftFolderPicker.getBoundingClientRect();
    const menu = draftFolderHost.getBoundingClientRect();
    return (
      pointInRect(point, {
        left: title.left - m.title,
        right: title.right + m.title,
        top: title.top - m.title,
        bottom: title.bottom + m.title,
      }) ||
      pointInRect(point, {
        left: menu.left - m.menuLeft,
        right: menu.right + m.menuRight,
        top: menu.top - m.menuTop,
        bottom: menu.bottom + m.menuBottom,
      })
    );
  }

  function onFolderMenuPointerMove(e) {
    const point = { x: e.clientX, y: e.clientY, t: performance.now() };
    if (
      folderMenuHoverOpened &&
      !pointInFolderHoverArea(point) &&
      !(folderMenuTriangle && pointInTriangle(point, ...folderMenuTriangle))
    ) {
      closeFolderMenuOnLeave();
      return;
    }
    if (pendingFolderFilter !== null && draftFolderHost.contains(e.target)) {
      clearTimeout(folderStallTimer);
      folderStallTimer = setTimeout(() => commitPendingFolderFilter("pointer paused"), FOLDER_AIM_STALL_MS);
    }
    folderMenuTrail.push(point);
    folderMenuTrail = folderMenuTrail.filter((p) => point.t - p.t < FOLDER_MENU_TRAIL_MS);
  }

  function setFolderMenuOpen(open) {
    const wasOpen = draftFolderMenu.classList.contains("open");
    draftFolderPicker.classList.toggle("open", open);
    draftFolderMenu.classList.toggle("open", open);
    draftFolderBtn.setAttribute("aria-expanded", String(open));
    if (open === wasOpen) return;
    if (open) {
      folderMenuOpenedWith = draftFolderFilter;
      folderMenuTrail = [];
      placeFolderMenu();
      document.addEventListener("mousemove", onFolderMenuPointerMove);
    } else {
      document.removeEventListener("mousemove", onFolderMenuPointerMove);
      folderMenuTriangle = null;
      folderMenuHoverOpened = false;
      clearPendingFolderFilter();
    }
  }

  function closeFolderMenuOnLeave() {
    folderMenuSuppressed = false;
    setFolderMenuOpen(false);
  }

  /** Keeps the menu open while the pointer travels from the title toward it, even across other elements. */
  function startFolderMenuTriangle() {
    const last = folderMenuTrail[folderMenuTrail.length - 1];
    if (draftFolderMenu.dataset.side !== "left" || !last) {
      folderMenuTriangle = null;
      return;
    }
    const rect = draftFolderHost.getBoundingClientRect();
    folderMenuTriangle = [
      { x: last.x + 2, y: last.y },
      { x: rect.right, y: rect.top },
      { x: rect.right, y: rect.bottom },
    ];
  }

  function openFolderMenuOnHover() {
    if (!canHover || folderMenuSuppressed || editingFolders) return;
    folderMenuTriangle = null;
    setFolderMenuOpen(true);
    folderMenuHoverOpened = true;
  }

  draftFolderPicker.addEventListener("mouseenter", openFolderMenuOnHover);
  draftFolderHost.addEventListener("mouseenter", openFolderMenuOnHover);
  draftFolderPicker.addEventListener("mouseleave", (e) => {
    if (!canHover || draftFolderHost.contains(e.relatedTarget)) return;
    if (!draftFolderMenu.classList.contains("open")) folderMenuSuppressed = false;
    else startFolderMenuTriangle();
  });
  document.documentElement.addEventListener("mouseleave", () => {
    if (folderMenuHoverOpened) closeFolderMenuOnLeave();
  });
  draftFolderBtn.addEventListener("click", (e) => {
    if (editingFolders) return setEditingFolders(false);
    if (canHover && e.detail > 0) return;
    setFolderMenuOpen(!draftFolderMenu.classList.contains("open"));
  });
  draftFolderMenu.addEventListener("click", (e) => {
    if (e.target.closest("[data-action='edit-folders']")) return setEditingFolders(true);
    const item = e.target.closest("[data-filter]");
    if (!item) return;
    folderMenuSuppressed = true;
    clearPendingFolderFilter();
    setDraftFolderFilter(item.dataset.filter);
    setFolderMenuOpen(false);
  });
  draftFolderMenu.addEventListener("mouseover", (e) => {
    const item = canHover ? e.target.closest("[data-filter]") : null;
    if (item) selectFolderFilterOnHover(item.dataset.filter, { x: e.clientX, y: e.clientY, t: performance.now() });
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !draftFolderMenu.classList.contains("open")) return;
      e.stopPropagation();
      if (draftFolderFilter !== folderMenuOpenedWith) setDraftFolderFilter(folderMenuOpenedWith);
      setFolderMenuOpen(false);
      draftFolderBtn.focus();
    },
    true
  );
  document.addEventListener("pointerdown", (e) => {
    if (draftFolderPicker.contains(e.target) || draftFolderHost.contains(e.target)) return;
    setFolderMenuOpen(false);
  });
  window.addEventListener("resize", () => setFolderMenuOpen(false));

  draftListEl.addEventListener("keydown", (e) => {
    const input = e.target.closest(".draft-item-title-input");
    if (input) {
      const item = input.closest(".draft-item");
      const id = item?.dataset.id;
      if (!id) return;
      if (e.key === "Enter") {
        e.preventDefault();
        finishRename(id, input.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finishRename(id, input.value, { cancel: true });
      }
      return;
    }

    const item = e.target.closest(DRAFT_ROW_SELECTOR);
    if (!item || e.target !== item) return;
    if (e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const offset = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1;
      moveDraftListFocus(item, offset);
    } else if (e.key === "Enter") {
      e.preventDefault();
      void queueBrowserRouteNavigation(() => openDraft(item.dataset.id));
    }
  });

  draftListEl.addEventListener("focusout", (e) => {
    const input = e.target.closest(".draft-item-title-input");
    if (!input) return;
    const item = input.closest(".draft-item");
    const id = item?.dataset.id;
    if (!id || renamingDraftId !== id || renameSource !== "list") return;
    // Defer so Enter handler can run first
    setTimeout(() => {
      if (renamingDraftId === id && renameSource === "list") {
        finishRename(id, input.value);
      }
    }, 0);
  });

  draftHeaderTitleEl?.addEventListener("click", (e) => {
    e.preventDefault();
    startHeaderRename();
  });

  draftHeaderTitleInput?.addEventListener("keydown", (e) => {
    if (!isHeaderRenaming()) return;
    if (e.key === "Enter") {
      e.preventDefault();
      finishRename(renamingDraftId, draftHeaderTitleInput.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finishRename(renamingDraftId, draftHeaderTitleInput.value, { cancel: true });
    }
  });

  draftHeaderTitleInput?.addEventListener("focusout", () => {
    if (!isHeaderRenaming()) return;
    const id = renamingDraftId;
    const value = draftHeaderTitleInput.value;
    setTimeout(() => {
      if (renamingDraftId === id && renameSource === "header") {
        finishRename(id, value);
      }
    }, 0);
  });

  homeBtn.addEventListener("click", () => {
    void queueBrowserRouteNavigation(() => enterDraftsHome());
  });

  function syncMergeStatus() {
    const unresolved = unresolvedMergeConflictCount(currentHtml) > 0;
    hasConflict = unresolved;
    if (dirtyReviewing) {
      // Review hunks (dirty or clean pending-merge review) must not claim a live
      // merge conflict in the status bar.
      if (!unresolved && !pendingMerge) {
        dirtyReviewing = false;
        if (paneMode === "git") renderGitPane();
      }
      if (pendingMerge) {
        setStatus("merge ready; commit to finish merge");
      }
      updateMeta();
      return;
    }
    if (unresolved) {
      setStatus("merge conflict; choose a resolution for each change", "warn");
    } else if (pendingMerge) {
      setStatus("merge ready; commit to finish merge");
    } else if (
      statusLevel === "warn" &&
      /merge conflict|conflicts resolved|merge ready/i.test(statusMessage)
    ) {
      setStatus("");
    }
    updateMeta();
  }

  /** True for a live branch merge (pendingMerge), not dirty review. */
  function isActiveMerge({ pendingMerge: pending }) {
    return !!pending;
  }

  function takeAllTheirsConflicts() {
    currentHtml = htmlTakingTheirs(currentHtml);
  }

  async function leaveDirtyReview() {
    if (!dirtyReviewing) return;
    if (unresolvedMergeConflictCount(currentHtml) > 0) {
      const markedHtml = currentHtml;
      takeAllTheirsConflicts();
      workingDirty = true;
      suppressEditorUpdate = true;
      try {
        resolveAllConflictsToTheirs(tipTap, markedHtml);
      } finally {
        suppressEditorUpdate = false;
      }
      currentText = getPlain(tipTap);
      void store.hydrateImageElements(activeDraftId, editor, viewingOid);
      syncOverlayFromState();
    }
    debugEvent("review", "postTakeAllTheirs", { currentHtml });
    dirtyReviewing = false;
    hasConflict = unresolvedMergeConflictCount(currentHtml) > 0;
    syncDirtyBodyFromCurrent();
    refreshStatusLeft();
    syncHeaderTitle();
    persistActiveDraftSoon();
    await refreshWorkingDirty();
  }

  function setDirtyEditView(mode) {
    return withViewAnchor(() => applyDirtyEditView(mode));
  }

  async function applyDirtyEditView(mode) {
    if (mode !== "Text" && mode !== "Diff") return;
    if (mode === "Diff") await loadHtmlDiff();
    const leavingDiff = dirtyViewMode === "Diff" && mode === "Text";
    // Leaving Review must win over the pending-merge lock: review hunks look like
    // unresolved conflicts but are not a live merge conflict.
    if (dirtyReviewing) {
      await leaveDirtyReview();
      dirtyViewMode = mode;
      syncMergeStatus();
      renderGitPane();
      syncOverlayFromState();
      if (leavingDiff) {
        normalizeMathNodes(tipTap);
        pullFromEditor();
        syncDirtyBodyFromCurrent();
      }
      focusEditorSoon();
      persistUiStateSoon();
      return;
    }
    if (pendingMerge && unresolvedMergeConflictCount(currentHtml) > 0) return;
    if (
      !pendingMerge &&
      unresolvedMergeConflictCount(currentHtml) > 0
    ) {
      takeAllTheirsConflicts();
      hasConflict = false;
      workingDirty = true;
      applyRevisionToEditor();
      syncDirtyBodyFromCurrent();
      persistActiveDraftSoon();
    }
    dirtyViewMode = mode;
    renderGitPane();
    syncOverlayFromState();
    if (leavingDiff) {
      normalizeMathNodes(tipTap);
      pullFromEditor();
      syncDirtyBodyFromCurrent();
    }
    focusEditorSoon();
    persistUiStateSoon();
  }

  function enterDirtyReview() {
    return withViewAnchor(openDirtyReview);
  }

  async function openDirtyReview() {
    startTrace("review", "enter", { activeDraftId, currentBranchName });
    if (!activeDraftId || !store) {
      debugEvent("review", "skipped", { reason: "missing-draft-or-store" });
      return;
    }
    if (isViewingHistory()) return;
    if (pendingMerge && unresolvedMergeConflictCount(currentHtml) > 0) return;
    if (dirtyReviewing) return;
    if (unresolvedMergeConflictCount(currentHtml) > 0) return;
    if (!headOid) return;
    if (!workingDirty) return;
    await flushSaveTimer();
    pullFromEditor();
    const dirty = await store.isDirty(activeDraftId);
    if (!dirty) return;
    const head = await store.readHead(activeDraftId);
    if (!head) return;
    const headBody = head.html || head.text || "";
    debugEvent("review", "calculate", {
      headBody,
      currentHtml,
      label: currentBranchName || "HEAD",
    });
    const result = store.reviewWorkingTree(
      headBody,
      currentHtml,
      currentBranchName || "HEAD"
    );
    debugEvent("review", "result", {
      cleanMerge: result.cleanMerge,
      mergedText: result.mergedText,
      opCount: result.ops?.length || 0,
      ops: result.ops || [],
    });
    if (result.cleanMerge) return;
    currentHtml = result.mergedText || "<p></p>";
    hasConflict = true;
    dirtyReviewing = true;
    workingDirty = true;
    applyRevisionToEditor();
    syncDirtyBodyFromCurrent();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    persistActiveDraftSoon();
    renderGitPane();
    focusEditorSoon();
    persistUiStateSoon();
  }

  function replaceConflictAt(index, replacement, blockSide = "") {
    let resolvedInEditor = false;
    let googleHtml;
    if (blockSide) {
      const seg = parseConflictSegments(currentHtml)?.filter((s) => s.type === "conflict")[index];
      currentHtml = resolveBlockStateConflicts(currentHtml, blockSide, index);
      if (seg) {
        const chosen = seg[`${blockSide}State`] === "deleted" ? "" : seg[blockSide];
        resolvedInEditor = resolveBlockConflictInEditor(
          tipTap,
          index,
          chosen.trim() ? chosen : "",
          { googleHtml: dirtyReviewing ? seg.theirs : undefined }
        );
      }
    } else {
      const segments = parseConflictSegments(currentHtml);
      if (!segments) return;
      let conflictI = 0;
      const parts = [];
      for (const seg of segments) {
        if (seg.type === "text") {
          parts.push(seg.text);
          continue;
        }
        if (conflictI === index) {
          parts.push(replacement);
          if (dirtyReviewing) googleHtml = seg.theirs;
        } else {
          parts.push(
            formatConflictMarkers(
              seg.oursLabel,
              seg.ours,
              seg.theirsLabel,
              seg.theirs,
              seg.oursState,
              seg.theirsState
            )
          );
        }
        conflictI++;
      }
      currentHtml = parts.join("");
      resolvedInEditor = resolveConflictInEditor(tipTap, index, replacement, { googleHtml });
    }
    workingDirty = true;
    if (!resolvedInEditor) applyRevisionToEditor();
    syncDirtyBodyFromCurrent();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    persistActiveDraftSoon();
    focusEditorSoon();
  }

  function handleConflictAction(action, index) {
    const segments = parseConflictSegments(currentHtml);
    if (!segments) return;
    const conflicts = segments.filter((s) => s.type === "conflict");
    const seg = conflicts[index];
    if (!seg) return;
    if (action === "ours") {
      if (seg.oursState === "deleted" || seg.theirsState === "deleted") {
        replaceConflictAt(index, "", "ours");
        return;
      }
      replaceConflictAt(index, seg.ours);
      return;
    }
    if (action === "theirs") {
      if (seg.oursState === "deleted" || seg.theirsState === "deleted") {
        replaceConflictAt(index, "", "theirs");
        return;
      }
      replaceConflictAt(index, seg.theirs);
      return;
    }
    if (action === "both") {
      if (isFormatOnlyConflict(seg.ours, seg.theirs)) return;
      if (!stripHtml(seg.ours) || !stripHtml(seg.theirs)) return;
      replaceConflictAt(index, joinConflictBoth(seg.ours, seg.theirs));
    }
  }

  function paragraphIndexAtPos(doc, paraPos) {
    let idx = 0;
    let found = -1;
    doc.descendants((node, pos) => {
      if (found >= 0) return false;
      if (node.type.name !== "paragraph") return;
      if (pos === paraPos) found = idx;
      idx++;
    });
    return found;
  }

  function patchNthParagraphAlign(html, index, align) {
    let i = 0;
    return String(html || "").replace(/<p\b[^>]*>/gi, (tag) => {
      if (i++ !== index) return tag;
      let next = tag.replace(
        /\s*data-kindred-align-(?:ours|theirs|label-ours|label-theirs)\s*=\s*(["'])[\s\S]*?\1/gi,
        ""
      );
      if (/\bstyle\s*=/i.test(next)) {
        next = next.replace(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/i, (_, q, style) => {
          let s = String(style)
            .replace(/(?:^|;)\s*text-align\s*:\s*[^;]*/i, "")
            .replace(/^;\s*|\s*;$/g, "")
            .trim();
          s = s ? `${s}; text-align: ${align}` : `text-align: ${align}`;
          return `style=${q}${s}${q}`;
        });
      } else {
        next = next.replace(/^<p\b/i, `<p style="text-align: ${align}"`);
      }
      return next;
    });
  }

  function handleAlignConflictAction(action, paraPos) {
    if (!tipTap || paraPos == null) return;
    const node = tipTap.state.doc.nodeAt(paraPos);
    if (!node || node.type.name !== "paragraph") return;
    const chosen =
      action === "theirs" ? node.attrs.alignTheirs : node.attrs.alignOurs;
    if (!chosen) return;
    const paraIndex = paragraphIndexAtPos(tipTap.state.doc, paraPos);
    if (paraIndex < 0) return;

    suppressEditorUpdate = true;
    try {
      const tr = tipTap.state.tr.setNodeMarkup(paraPos, undefined, {
        ...node.attrs,
        textAlign: chosen,
        alignOurs: null,
        alignTheirs: null,
        alignLabelOurs: null,
        alignLabelTheirs: null,
      });
      tipTap.view.dispatch(tr);
    } finally {
      suppressEditorUpdate = false;
    }

    if (conflictMarkerCount(currentHtml) > 0) {
      currentHtml = patchNthParagraphAlign(currentHtml, paraIndex, chosen);
    } else {
      currentHtml = tipTap.getHTML();
    }
    currentText = getPlain(tipTap);
    workingDirty = true;
    syncDirtyBodyFromCurrent();
    syncOverlayFromState();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    persistActiveDraftSoon();
    focusEditorSoon();
  }

  function handleTableConflictAction(action, tablePos, conflictId = null) {
    if (!tipTap || tablePos == null) return;
    const node = tipTap.state.doc.nodeAt(tablePos);
    if (!node || node.type.name !== "table") return;
    const chosenHtml =
      conflictId && node.attrs.tableConflicts
        ? resolveTableConflictHtml(blockToHtml(node), conflictId, action)
        : action === "theirs"
          ? node.attrs.tableTheirs
          : node.attrs.tableOurs;
  
    suppressEditorUpdate = true;
    try {
      let tr;
      if (chosenHtml && chosenHtml.trim()) {
        const chosenDoc = htmlToDoc(chosenHtml);
        const chosenTableNode = chosenDoc.content?.[0];
        if (chosenTableNode) {
          tr = tipTap.state.tr.replaceWith(
            tablePos,
            tablePos + node.nodeSize,
            tipTap.schema.nodeFromJSON(chosenTableNode)
          );
        }
      } else {
        // Table was deleted on chosen side: delete the node from the doc
        tr = tipTap.state.tr.delete(tablePos, tablePos + node.nodeSize);
      }
      if (tr) tipTap.view.dispatch(tr);
    } finally {
      suppressEditorUpdate = false;
    }
  
    pullFromEditor();
    workingDirty = true;
    syncDirtyBodyFromCurrent();
    syncOverlayFromState();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    persistActiveDraftSoon();
    focusEditorSoon();
  }

  function listBlockIndexAtPos(doc, listPos) {
    let idx = 0;
    let found = -1;
    doc.descendants((node, pos) => {
      if (found >= 0) return false;
      if (node.type.name !== "bulletList" && node.type.name !== "orderedList") return;
      if (pos === listPos) found = idx;
      idx++;
    });
    return found;
  }

  function patchNthTopLevelList(html, index, listHtml) {
    const raw = String(html || "");
    const doc = new DOMParser().parseFromString(
      `<div id="__kindred_root">${raw}</div>`,
      "text/html"
    );
    const root = doc.getElementById("__kindred_root");
    if (!root) return raw;
    const lists = [...root.children].filter(
      (el) => el.tagName === "UL" || el.tagName === "OL"
    );
    if (index < 0 || index >= lists.length) return raw;
    if (!String(listHtml || "").trim()) {
      lists[index].remove();
      return root.innerHTML;
    }
    const parsed = new DOMParser().parseFromString(listHtml, "text/html");
    const newList = parsed.querySelector("ul, ol");
    if (!newList) return raw;
    lists[index].replaceWith(doc.importNode(newList, true));
    return root.innerHTML;
  }

  function handleListConflictAction(action, listPos, conflictId = null) {
    if (!tipTap || listPos == null) return;
    const node = tipTap.state.doc.nodeAt(listPos);
    if (!node || (node.type.name !== "bulletList" && node.type.name !== "orderedList")) return;
    const listIndex = listBlockIndexAtPos(tipTap.state.doc, listPos);
    const chosenHtml =
      conflictId && node.attrs.listConflicts
        ? resolveListConflictHtml(blockToHtml(node), conflictId, action)
        : action === "theirs"
          ? node.attrs.listTheirs
          : node.attrs.listOurs;

    suppressEditorUpdate = true;
    try {
      let tr;
      if (chosenHtml && chosenHtml.trim()) {
        const chosenDoc = htmlToDoc(chosenHtml);
        const chosenListNode = chosenDoc.content?.[0];
        if (chosenListNode) {
          tr = tipTap.state.tr.replaceWith(
            listPos,
            listPos + node.nodeSize,
            tipTap.schema.nodeFromJSON(chosenListNode)
          );
        }
      } else {
        tr = tipTap.state.tr.delete(listPos, listPos + node.nodeSize);
      }
      if (tr) tipTap.view.dispatch(tr);
    } finally {
      suppressEditorUpdate = false;
    }

    if (conflictMarkerCount(currentHtml) > 0 && listIndex >= 0) {
      currentHtml = patchNthTopLevelList(currentHtml, listIndex, chosenHtml);
      currentText = getPlain(tipTap);
    } else {
      pullFromEditor();
    }
    workingDirty = true;
    hasConflict = unresolvedMergeConflictCount(currentHtml) > 0;
    syncDirtyBodyFromCurrent();
    syncOverlayFromState();
    syncMergeStatus();
    refreshStatusLeft();
    syncHeaderTitle();
    updateCommitBtn();
    persistActiveDraftSoon();
    focusEditorSoon();
  }

  function protectLt(s) {
    return s.replace(/</g, HTMLDIFF_LT);
  }

  function unprotectLt(s) {
    return s.replaceAll(HTMLDIFF_LT, "<");
  }

  function joinWords(words, start, end) {
    return unprotectLt(words.slice(start, end).join(""));
  }

  /** Glue between word edits: whitespace / punctuation only (no letters or digits). */
  function isShortEqual(text) {
    return text.length > 0 && text.length <= 16 && !/[\p{L}\p{N}]/u.test(text);
  }

  function changeTexts(run) {
    let del = "";
    let ins = "";
    for (const [op, data] of run) {
      if (op === DIFF_DELETE) del += data;
      else if (op === DIFF_INSERT) ins += data;
    }
    return { del, ins };
  }

  function flattenChangeRun(run) {
    const { del, ins } = changeTexts(run);
    const out = [];
    if (del) out.push([DIFF_DELETE, del]);
    if (ins) out.push([DIFF_INSERT, ins]);
    return out;
  }

  /** Merge change hunks split only by short equals into one phrase-level replace. */
  function coalesceShortEquals(parts) {
    const out = [];
    let i = 0;
    while (i < parts.length) {
      if (parts[i][0] === DIFF_EQUAL) {
        out.push(parts[i]);
        i++;
        continue;
      }
  
      let run = [];
      while (i < parts.length && parts[i][0] !== DIFF_EQUAL) {
        run.push(parts[i]);
        i++;
      }
  
      while (
        i < parts.length &&
        parts[i][0] === DIFF_EQUAL &&
        isShortEqual(parts[i][1]) &&
        i + 1 < parts.length &&
        parts[i + 1][0] !== DIFF_EQUAL
      ) {
        const eq = parts[i][1];
        i++;
        const next = [];
        while (i < parts.length && parts[i][0] !== DIFF_EQUAL) {
          next.push(parts[i]);
          i++;
        }
        const L = changeTexts(run);
        const R = changeTexts(next);
        
        // eq was equal on both sides, so include it in both del (base) and ins (current)
        let del = L.del + eq + R.del;
        let ins = L.ins + eq + R.ins;
  
        run = [];
        if (del) run.push([DIFF_DELETE, del]);
        if (ins) run.push([DIFF_INSERT, ins]);
      }
  
      out.push(...flattenChangeRun(run));
    }
    return out;
  }

  function wordDiffParts(oldText, newText) {
    if (oldText === newText) {
      return newText ? [[DIFF_EQUAL, newText]] : [];
    }
    const hd = new HtmlDiff(protectLt(oldText), protectLt(newText));
    hd.splitInputsIntoWords();
    hd.matchGranularity = Math.min(4, hd.oldWords.length, hd.newWords.length);
    const ops = hd.operations();
    const parts = [];
    for (const opp of ops) {
      const action = opp.action;
      if (action === HTMLDIFF_ACTION.none) continue;
      if (action === HTMLDIFF_ACTION.equal) {
        parts.push([
          DIFF_EQUAL,
          joinWords(hd.newWords, opp.startInNew, opp.endInNew),
        ]);
      } else if (action === HTMLDIFF_ACTION.delete) {
        parts.push([
          DIFF_DELETE,
          joinWords(hd.oldWords, opp.startInOld, opp.endInOld),
        ]);
      } else if (action === HTMLDIFF_ACTION.insert) {
        parts.push([
          DIFF_INSERT,
          joinWords(hd.newWords, opp.startInNew, opp.endInNew),
        ]);
      } else if (action === HTMLDIFF_ACTION.replace) {
        parts.push([
          DIFF_DELETE,
          joinWords(hd.oldWords, opp.startInOld, opp.endInOld),
        ]);
        parts.push([
          DIFF_INSERT,
          joinWords(hd.newWords, opp.startInNew, opp.endInNew),
        ]);
      }
    }
    return coalesceShortEquals(parts);
  }

  function chatSuggestionDiffParts(original, replacement) {
    if (typeof HtmlDiff === "undefined") {
      console.debug("kindred: suggestion diff skipped (HtmlDiff not loaded yet)");
      void loadHtmlDiff().catch((error) => console.warn("HtmlDiff load failed:", error));
      return null;
    }
    return suggestionDiffParts(original, replacement, wordDiffParts);
  }

  /** Project AST ops → plain DIFF parts (shape from aligner; words inside replace). */
  function diffsFromAstOps(ops) {
    const parts = [];
    let firstCurrent = true;
    let firstBase = true;
  
    for (const op of ops) {
      if (op.type === "equal") {
        const text = docToPlainText(op.node);
        if (!text) continue; // Skip empty blocks so no phantom \n\n is added
  
        if (!firstCurrent) parts.push([DIFF_EQUAL, "\n\n"]);
        firstCurrent = false;
        firstBase = false;
        parts.push([DIFF_EQUAL, text]);
        continue;
      }
  
      if (op.type === "replace") {
        const oldT = docToPlainText(op.base || op.ours);
        const newT = docToPlainText(op.theirs);
        if (!oldT && !newT) continue;
  
        if (isStructuralBlock(op.ours || op.theirs || op.base)) {
          if (!firstCurrent && newT) parts.push([DIFF_EQUAL, "\n\n"]);
          if (newT) {
            firstCurrent = false;
            parts.push([DIFF_EQUAL, newT]);
          }
          firstBase = false;
          continue;
        }
  
        // If new text was emptied, treat it as a delete
        if (oldT && !newT) {
          if (!firstBase) parts.push([DIFF_DELETE, "\n\n"]);
          firstBase = false;
          parts.push([DIFF_DELETE, oldT]);
          continue;
        }
  
        if (!firstCurrent) parts.push([DIFF_EQUAL, "\n\n"]);
        firstCurrent = false;
        firstBase = false;
        const inner = wordDiffParts(oldT, newT);
        if (inner.length) parts.push(...inner);
        else if (newT) parts.push([DIFF_EQUAL, newT]);
        continue;
      }
  
      if (op.type === "insert") {
        const text = docToPlainText(op.theirs || op.node);
        if (!text) continue;
  
        if (!firstCurrent) parts.push([DIFF_INSERT, "\n\n"]);
        firstCurrent = false;
  
        if (isStructuralBlock(op.theirs || op.node)) {
          parts.push([DIFF_EQUAL, text]);
        } else {
          parts.push([DIFF_INSERT, text]);
        }
        continue;
      }
  
      if (op.type === "delete") {
        if (isStructuralBlock(op.base || op.ours)) {
          continue;
        }
        if (op.side === "theirs") {
          const text = docToPlainText(op.base || op.ours);
          if (!text) continue;
  
          if (!firstBase) parts.push([DIFF_DELETE, "\n\n"]);
          firstBase = false;
          parts.push([DIFF_DELETE, text]);
        } else if (op.side === "ours") {
          const text = docToPlainText(op.theirs || op.base);
          if (!text) continue;
  
          if (!firstCurrent) parts.push([DIFF_INSERT, "\n\n"]);
          firstCurrent = false;
          parts.push([DIFF_INSERT, text]);
        }
      }
    }
  
    return parts;
  }

  function diffs(baselineText, current, baseDoc, currentDoc) {
    const key = baselineText + "\0" + current;
    if (diffsCacheKey === key) {
      debugEvent("diff", "cache-hit", { baselineText, current, parts: diffsCacheParts });
      return diffsCacheParts;
    }

    debugEvent("diff", "start", {
      baselineText,
      current,
      hasBaseDoc: Boolean(baseDoc),
      hasCurrentDoc: Boolean(currentDoc),
    });
    let parts;
    if (baseDoc && currentDoc) {
      try {
        const ops = alignTwoWay(baseDoc, currentDoc);
        parts = diffsFromAstOps(ops);
        // Guard: if AST projection disagrees with plain equality, fall back.
        const projectedCurrent = parts
          .filter(([op]) => op !== DIFF_DELETE)
          .map(([, text]) => text)
          .join("")
          .replace(/\u00a0/g, " ");
        
        const exactCurrent = String(current || "")
          .replace(/\u00a0/g, " ");
        
        if (projectedCurrent !== exactCurrent) {
          debugEvent("diff", "ast-projection-mismatch", {
            projectedCurrent,
            current: exactCurrent,
            projectedLength: projectedCurrent.length,
            currentLength: exactCurrent.length,
            delta: exactCurrent.length - projectedCurrent.length,
          });
        
          parts = null;
        } else {
          debugEvent("diff", "strategy", { type: "ast", opCount: ops.length });
        }
      } catch (error) {
        debugEvent("diff", "ast-error", { message: String(error?.message || error) });
        parts = null;
      }
    }

    if (!parts) {
      setStatus("ast doc mismatch; check console", "danger");
    }

    debugEvent("diff", "result", { partCount: parts.length, parts });
    diffsCacheKey = key;
    diffsCacheParts = parts;
    return parts;
  }

  function workingTreeChangeCounts() {
    if (isViewingHistory()) return { additions: 0, deletions: 0 };
    if (typeof HtmlDiff === "undefined") {
      if (!statusDiffLoading) {
        statusDiffLoading = true;
        void loadHtmlDiff()
          .then(() => updateMeta())
          .catch((error) => {
            statusDiffLoading = false;
            debugEvent("status", "diff-load-error", {
              message: String(error?.message || error),
            });
          });
      }
      return { additions: 0, deletions: 0 };
    }
    return wordDiffParts(headPlain, dirtyText).reduce(
      (counts, [op, text]) => {
        const words = countStatsText(text).words;
        if (op === DIFF_INSERT) counts.additions += words;
        if (op === DIFF_DELETE) counts.deletions += words;
        return counts;
      },
      { additions: 0, deletions: 0 }
    );
  }

  function caretSelectionOffsets() {
    if (!tipTap) return { from: 0, to: 0 };
    const { from, to } = tipTap.state.selection;
    const doc = tipTap.state.doc;
    const fromOff = plainOffsetForPmPos(doc, from);
    const toOff = plainOffsetForPmPos(doc, to);
    return { from: Math.min(fromOff, toOff), to: Math.max(fromOff, toOff) };
  }

  function isEmptyChatList() {
    return !!activeDraftId && chatView === "list" && !chatRecords.length;
  }

  function composerVisibleForChatState() {
    return isEmptyChatList() || (chatView === "thread" && !!activeChatId);
  }

  function canUseComposer() {
    if (!activeDraftId || !composerVisibleForChatState()) return false;
    if (markdownState === "error") return false;
    if (chatBusy || converting || gitBusy || isViewingHistory()) return false;
    return true;
  }

  function resizeTextarea(el) {
    if (!el) return;
    if (!el.value) {
      el.style.height = "";
      return;
    }
    const maxPx = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--size-composer-max"),
    ) || 128;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  }

  function syncChatComposer() {
    const show = !!(activeDraftId && paneMode === "chat" && composerVisibleForChatState());
    chatComposer.hidden = !show;
    if (!show) {
      chatComposer.classList.remove("is-separated");
      return;
    }
    const enabled = canUseComposer();
    chatInput.placeholder = "Ask about the draft...";
    chatInput.setAttribute("aria-label", "Ask about the draft");
    if (document.activeElement !== chatInput) {
      chatInput.value = composerDraft;
      resizeTextarea(chatInput);
    }
    chatInput.disabled = false; //the input text box itself should always be enabled.
    const pendingCount = pendingChatComments(activeChat()).length;
    chatSend.disabled = !enabled || !((chatInput.value || "").trim() || pendingCount);
    chatCommentStrip.hidden = !pendingCount;
    chatCommentStrip.textContent = `${pendingCount} comment${pendingCount === 1 ? "" : "s"}`;
    chatComposer.setAttribute("aria-busy", chatBusy ? "true" : "false");
    requestAnimationFrame(() => syncComposerSeparators());
  }

  function scrollAreaOverflows(el) {
    if (!el) return false;
    return el.scrollHeight > el.clientHeight + 1;
  }

  function scrollAreaAtBottom(el) {
    if (!el) return true;
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  }

  function composerNeedsSeparator(scrollEl) {
    return scrollAreaOverflows(scrollEl) && !scrollAreaAtBottom(scrollEl);
  }

  function syncComposerSeparators() {
    if (!chatComposer.hidden) {
      chatComposer.classList.toggle(
        "is-separated",
        composerNeedsSeparator(feedbackEl)
      );
    } else {
      chatComposer.classList.remove("is-separated");
    }

  }

  function setFollowChatStream(follow) {
    if (followChatStream === follow) return;
    followChatStream = follow;
    console.debug(`Chat stream scroll following ${follow ? "resumed" : "paused"}`);
  }

  function bindChatScrollIntent(el) {
    const pauseFollow = () => setFollowChatStream(false);
    let touchStartY = 0;
    el.addEventListener("wheel", (event) => {
      if (event.deltaY < 0) pauseFollow();
    }, { passive: true });
    el.addEventListener("keydown", (event) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) pauseFollow();
    });
    el.addEventListener("touchstart", (event) => {
      touchStartY = event.touches[0].clientY;
    }, { passive: true });
    el.addEventListener("touchmove", (event) => {
      if (event.touches[0].clientY > touchStartY) pauseFollow();
      touchStartY = event.touches[0].clientY;
    }, { passive: true });
    el.addEventListener("pointerdown", (event) => {
      draggingChatScrollbar = event.target === el && event.offsetX >= el.clientWidth;
    });
    window.addEventListener("pointerup", () => {
      draggingChatScrollbar = false;
    });
  }

  function bindComposerScrollWatch(el) {
    if (!el || el.dataset.sepScroll === "1") return;
    el.dataset.sepScroll = "1";
    bindChatScrollIntent(el);
    el.addEventListener("scroll", () => {
      if (scrollAreaAtBottom(el)) setFollowChatStream(true);
      else if (draggingChatScrollbar) setFollowChatStream(false);
      syncComposerSeparators();
    }, {
      passive: true,
    });
  }

  function renderChatList() {
    if (!chatListEl) return;
    if (!chatRecords.length) {
      chatListEl.innerHTML =
        `<p class="draft-list-empty">No chats yet. Send a message to start one.</p>`;
      return;
    }
    const sorted = chatRecords
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    chatListEl.innerHTML = sorted
      .map((c) => {
        const branch = c.lastBranch ? ` · ${c.lastBranch}` : "";
        const title = escapeHtml(c.title || store.DEFAULT_CHAT_TITLE);
        const renaming = renamingChatId === c.id;
        const titleHtml = renaming
          ? `<input class="draft-item-title-input" data-action="rename-input" value="${title}" aria-label="Chat title" />`
          : `<span class="draft-item-title">${title}</span>`;
        return (
          `<div class="draft-item" role="listitem" data-id="${escapeHtml(c.id)}">` +
          `<div class="draft-item-body" data-action="open">` +
          titleHtml +
          `<span class="draft-item-meta">${escapeHtml(formatDraftTime(c.updatedAt))}${escapeHtml(branch)}</span>` +
          `</div>` +
          `<div class="draft-item-actions">` +
          `<button type="button" class="draft-item-delete" data-action="delete" title="Delete chat" aria-label="Delete chat">×</button>` +
          `</div></div>`
        );
      })
      .join("");
    if (renamingChatId) {
      const input = chatListEl.querySelector(
        `.draft-item[data-id="${CSS.escape(renamingChatId)}"] .draft-item-title-input`
      );
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  function renderChatThread({ stickBottom = false } = {}) {
    const chat = activeChat();
    if (chat && markdownState !== "ready") {
      feedbackEl.innerHTML = markdownState === "loading"
        ? `<p class="muted">Loading chat renderer...</p>`
        : `<p class="muted">Chat renderer unavailable. Refresh the page to retry.</p>`;
      return;
    }
    renderedChatId = chat?.id || null;
    renderedDraftId = activeDraftId;
    if (!chat) {
      feedbackEl.innerHTML = `<p class="muted">Select or create a chat.</p>`;
      return;
    }
    const messages = chat.messages || [];
    const scrollTop = feedbackEl.scrollTop;
    const wasAtBottom = scrollAreaAtBottom(feedbackEl);
    if (!messages.length) {
      feedbackEl.innerHTML = `<p class="chat-thread-empty">Ask anything about the draft.</p>`;
    } else {
      feedbackEl.innerHTML =
        `<div class="chat-thread" role="log" aria-live="polite" contenteditable="true" spellcheck="false">` +
        messages
              .map((m, index) => {
                const role = m.role === "assistant" ? "assistant" : "user";

                let thinkingHtml = "";
                if (role === "assistant" && typeof m.thinking === "string") {
                  const isCollapsed = m.thinkingCollapsed !== false;
                  const btnHtml =
                    `<div class="chat-thinking-label">` +
                    `<span class="chat-thinking-chevron" data-chat-action="toggle-thinking" data-msg-index="${index}">${CHEVRON_SVG}</span>` +
                    `<span>Thinking</span>` +
                    `</div>`;
                  if (isCollapsed) {
                    thinkingHtml = `<div class="chat-thinking is-collapsed">${btnHtml}</div>`;
                  } else {
                    thinkingHtml = `<div class="chat-thinking"><div class="chat-thinking-body">${renderMarkdown(m.thinking)}</div>${btnHtml}</div>`;
                  }
                }
  
                const body = role === "assistant"
                  ? `${thinkingHtml}${renderCoachReply(m.content || "", index)}`
                  : escapeHtml(m.content || "");
                return (
                  `<div class="chat-msg ${role}" data-msg-index="${index}">` +
                  `<div class="chat-msg-body">${body}</div>` +
                  renderChatComments(m) +
                  `</div>`
                );
              })
              .join("") +
        `</div>`;
      placeInlineComments();
    }
    requestAnimationFrame(() => {
      if (stickBottom || wasAtBottom) {
        feedbackEl.scrollTop = feedbackEl.scrollHeight;
      } else {
        feedbackEl.scrollTop = scrollTop;
      }
      feedbackEl
        .querySelectorAll(".chat-thinking-chevron")
        .forEach((el) => el.setAttribute("contenteditable", "false"));
      bindComposerScrollWatch(feedbackEl);
      syncComposerSeparators();
      highlightCommentAnchors();
    });
  }

  function renderChatComments(message) {
    if (message.role === "user") return "";
    const boxes = (message.comments || [])
      .map((c) =>
        c.replyIndex === null
          ? `<div class="chat-comment" contenteditable="false" data-comment-id="${escapeHtml(c.id)}">` +
            `<div class="chat-comment-note" contenteditable="plaintext-only" role="textbox" aria-label="Comment">${escapeHtml(c.note)}</div></div>`
          : `<div class="chat-comment is-delivered" contenteditable="false" data-comment-id="${escapeHtml(c.id)}"><span>${escapeHtml(c.note)}</span>` +
            `</div>`
      )
      .join("");
    return `<div class="chat-msg-comments" contenteditable="false">${boxes}</div>`;
  }

  function pendingChatComments(chat) {
    return (chat?.messages || []).flatMap((m) => (m.comments || []).filter((c) => c.replyIndex === null));
  }

  const COMMENT_BLOCKS = "p, li, h1, h2, h3, pre, blockquote";

  function textNodes(root) {
    return document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement.closest(".chat-comment, .chat-thinking") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
  }

  function plainText(root) {
    const walker = textNodes(root);
    let text = "";
    while (walker.nextNode()) text += walker.currentNode.data;
    return text;
  }

  function textOffset(body, container, offset) {
    const point = document.createRange();
    point.setStart(container, offset);
    const walker = textNodes(body);
    let total = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node === container) return total + offset;
      if (point.comparePoint(node, node.length) > 0) break;
      total += node.length;
    }
    return total;
  }

  function bodyTextRange(body, start, end) {
    const range = document.createRange();
    const walker = textNodes(body);
    let offset = 0;
    let started = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const nodeEnd = offset + node.length;
      if (!started && start < nodeEnd) {
        range.setStart(node, start - offset);
        started = true;
      }
      if (started && end <= nodeEnd) {
        range.setEnd(node, end - offset);
        return range;
      }
      offset = nodeEnd;
    }
    return null;
  }

  const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

  function sentenceAt(body, offset) {
    const textLength = plainText(body).length;
    if (!textLength) return null;
    const point = Math.min(offset, textLength - 1);
    const probe = bodyTextRange(body, point, point + 1);
    if (!probe) return null;
    const block = probe.startContainer.parentElement.closest(COMMENT_BLOCKS);
    const scope = block && body.contains(block) ? block : body;
    const scopeStart = textOffset(body, scope, 0);
    for (const { index, segment } of sentenceSegmenter.segment(plainText(scope))) {
      if (point - scopeStart >= index + segment.length) continue;
      const start = scopeStart + index + segment.length - segment.trimStart().length;
      const end = scopeStart + index + segment.trimEnd().length;
      return end > start ? { start, end } : null;
    }
    return null;
  }

  function splitBlockAfter(block, container, offset) {
    const rest = document.createRange();
    rest.setStart(container, offset);
    rest.setEnd(block, block.childNodes.length);
    if (!rest.toString().trim()) return null;
    const tail = block.cloneNode(false);
    tail.append(rest.extractContents());
    block.classList.add("is-split");
    tail.classList.add("is-split-tail");
    return tail;
  }

  function placeInlineComments() {
    activeChat()?.messages?.forEach((m, index) => {
      const message = feedbackEl.querySelector(`.chat-msg[data-msg-index="${index}"]`);
      const body = message?.querySelector(".chat-msg-body");
      const lastPlaced = new Map();
      [...(m.comments || [])]
        .sort((a, b) => a.end - b.end)
        .forEach((c) => {
          const box = message.querySelector(`.chat-comment[data-comment-id="${c.id}"]`);
          const range = body && bodyTextRange(body, c.start, c.end);
          const block = range?.endContainer.parentElement.closest(COMMENT_BLOCKS);
          if (!box || !block || !body.contains(block)) return;
          if (block.matches("li")) {
            block.append(box);
            return;
          }
          const tail = splitBlockAfter(block, range.endContainer, range.endOffset);
          block.classList.add("is-split");
          (lastPlaced.get(block) || block).after(box);
          if (tail) box.after(tail);
          lastPlaced.set(block, box);
        });
    });
  }

  function chipOf(node) {
    return (node.nodeType === 1 ? node : node.parentElement)?.closest(".chat-mention, .chat-suggestion");
  }

  function chipTextBounds(body, chip) {
    const start = textOffset(body, chip, 0);
    return { start, end: start + plainText(chip).length };
  }

  function highlightCommentAnchors() {
    feedbackEl.querySelectorAll(".has-comment").forEach((el) => el.classList.remove("has-comment"));
    if (!CSS.highlights) return;
    const ranges = [];
    activeChat()?.messages?.forEach((m, index) => {
      const body = feedbackEl.querySelector(`.chat-msg[data-msg-index="${index}"] .chat-msg-body`);
      (m.comments || []).forEach((c) => {
        const range = body && bodyTextRange(body, c.start, c.end);
        if (!range) return;
        const chip = chipOf(range.startContainer);
        const chipBounds = chip && chipTextBounds(body, chip);
        if (chipBounds?.start === c.start && chipBounds.end === c.end) chip.classList.add("has-comment");
        else ranges.push(range);
      });
    });
    CSS.highlights.set("chat-comment", new Highlight(...ranges));
  }

  function startChatComment(firstChars) {
    const chat = activeChat();
    const message = selectedChatMessage();
    if (!chat || chatBusy || !message?.classList.contains("assistant")) return;
    const body = message.querySelector(".chat-msg-body");
    const selected = window.getSelection().getRangeAt(0);
    const outside = (node) => !body.contains(node) || node.parentElement.closest(".chat-comment, .chat-thinking");
    if (outside(selected.startContainer) || outside(selected.endContainer)) return;
    const selectedStart = textOffset(body, selected.startContainer, selected.startOffset);
    const selectedEnd = textOffset(body, selected.endContainer, selected.endOffset);
    const text = plainText(body);
    const chipStart = chipOf(selected.startContainer);
    let anchor;
    if (chipStart && (selected.collapsed || chipStart === chipOf(selected.endContainer))) {
      anchor = chipTextBounds(body, chipStart);
    } else if (selected.collapsed) {
      anchor = sentenceAt(body, selectedStart);
    } else {
      const chosen = text.slice(selectedStart, selectedEnd);
      const start = selectedStart + chosen.length - chosen.trimStart().length;
      anchor = { start, end: selectedStart + chosen.trimEnd().length };
    }
    if (!anchor || anchor.end <= anchor.start) return;
    const quote = text.slice(anchor.start, anchor.end);
    const comment = {
      id: crypto.randomUUID(),
      quote,
      note: firstChars,
      start: anchor.start,
      end: anchor.end,
      replyIndex: null,
    };
    const target = chat.messages[Number(message.dataset.msgIndex)];
    target.comments = [...(target.comments || []), comment];
    renderChatThread();
    syncChatComposer();
    const note = feedbackEl.querySelector(`[data-comment-id="${comment.id}"] .chat-comment-note`);
    note.focus();
    window.getSelection().selectAllChildren(note);
    window.getSelection().collapseToEnd();
  }

  function selectedCommentNote() {
    const anchorNode = window.getSelection()?.anchorNode;
    const element = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
    const note = element?.closest(".chat-comment-note");
    return note && feedbackEl.contains(note) ? note : null;
  }

  function caretAtNoteEdge(note, atEnd) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed || !note.contains(selection.anchorNode)) return false;
    const rest = document.createRange();
    rest.selectNodeContents(note);
    if (atEnd) rest.setStart(selection.anchorNode, selection.anchorOffset);
    else rest.setEnd(selection.anchorNode, selection.anchorOffset);
    return rest.toString() === "";
  }

  function moveCaretOutOfComment(note, forward) {
    const box = note.closest(".chat-comment");
    const thread = feedbackEl.querySelector(".chat-thread");
    const walker = document.createTreeWalker(thread, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.data.trim() && !node.parentElement.closest(".chat-comment, [contenteditable='false']")
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    let target = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const following = box.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING;
      if (forward && following) {
        target = node;
        break;
      }
      if (!forward && !following) target = node;
    }
    if (!target) {
      if (forward) chatInput.focus();
      return;
    }
    thread.focus();
    const range = document.createRange();
    range.setStart(target, forward ? 0 : target.length);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function discardEmptyChatComments() {
    const anchorNode = window.getSelection()?.anchorNode;
    const focused = (anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement)?.closest(".chat-comment-note");
    const empty = [...feedbackEl.querySelectorAll(".chat-comment-note")].filter(
      (note) => note !== focused && !note.textContent.trim()
    );
    if (!empty.length) return;
    empty.forEach((note) => removeChatComment(note.closest("[data-comment-id]").dataset.commentId));
    renderChatThread();
    syncChatComposer();
  }

  function cancelChatComment(id) {
    const messages = activeChat()?.messages || [];
    const msgIndex = messages.findIndex((m) => m.comments?.some((c) => c.id === id));
    const anchorEnd = messages[msgIndex]?.comments.find((c) => c.id === id).end;
    removeChatComment(id);
    renderChatThread();
    syncChatComposer();
    const body = feedbackEl.querySelector(`.chat-msg[data-msg-index="${msgIndex}"] .chat-msg-body`);
    const anchor = body && bodyTextRange(body, anchorEnd - 1, anchorEnd);
    feedbackEl.querySelector(".chat-thread").focus();
    if (!anchor) return;
    anchor.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(anchor);
  }

  function removeChatComment(id) {
    const chat = activeChat();
    chat?.messages.forEach((m) => {
      if (m.comments?.some((c) => c.id === id)) m.comments = m.comments.filter((c) => c.id !== id);
    });
  }

  function mergeConflictContext() {
    if (!currentHtml || unresolvedMergeConflictCount(currentHtml) === 0) return "";
    const segments = parseConflictSegments(currentHtml) || [];
    const textConflicts = segments
      .filter((segment) => segment.type === "conflict")
      .map((segment, index) =>
        `Conflict ${index + 1} (${segment.oursLabel || "current"} / ${segment.theirsLabel || "incoming"}):\n` +
        `Current: ${stripHtml(segment.ours)}\nIncoming: ${stripHtml(segment.theirs)}`
      );
    const doc = new DOMParser().parseFromString(currentHtml, "text/html");
    const alignmentConflicts = [...doc.querySelectorAll("[data-kindred-align-ours]")].map((el, index) =>
      `Alignment conflict ${index + 1}: ${el.textContent || "paragraph"} ` +
      `(${el.getAttribute("data-kindred-align-ours")} / ${el.getAttribute("data-kindred-align-theirs")})`
    );
    return [...textConflicts, ...alignmentConflicts].join("\n\n");
  }

  function draftRange(start, end) {
    if (!tipTap) return null;
    const range = plainOffsetsToPmRange(tipTap.state.doc, start, end);
    if (range.to < range.from) {
      setStatus("the requested character range is invalid", "warn");
      return null;
    }
    return range;
  }

  function mentionDraftRange(start, end) {
    const range = draftRange(start, end);
    if (!range) {
      return;
    }
    tipTap.commands.focus();
    tipTap.commands.setTextSelection(range);
  }

  function resolveTextAnchor(anchor) {
    if (!anchor || typeof anchor !== "object") return null;
    const original = typeof anchor.original === "string" ? anchor.original : null;
    const prefix = typeof anchor.prefix === "string" ? anchor.prefix : null;
    const suffix = typeof anchor.suffix === "string" ? anchor.suffix : null;
    if (!original || prefix == null || suffix == null) return null;
  
    const matchesContext = (start) =>
      currentText.slice(start, start + original.length) === original &&
      currentText.slice(Math.max(0, start - prefix.length), start) === prefix &&
      currentText.slice(start + original.length, start + original.length + suffix.length) === suffix;
  
    const declaredStart = Number(anchor.start);
    const hasDeclaredStart = Number.isInteger(declaredStart);
  
    if (hasDeclaredStart && matchesContext(declaredStart)) {
      return { start: declaredStart, end: declaredStart + original.length, original };
    }
  
    const matches = [];
    for (let start = currentText.indexOf(original); start !== -1; start = currentText.indexOf(original, start + 1)) {
      if (matchesContext(start)) matches.push(start);
    }
  
    if (matches.length === 1) {
      return { start: matches[0], end: matches[0] + original.length, original };
    }

    if (matches.length > 1 && hasDeclaredStart) {
      const closestStart = matches.reduce((best, curr) =>
        Math.abs(curr - declaredStart) < Math.abs(best - declaredStart) ? curr : best
      );

      return { start: closestStart, end: closestStart + original.length, original };
    } 

    const stripPunct = (s) => String(s || "")
      .replace(/[^\p{L}\p{N}\s]/gu, "")
      .replace(/\s+/g, " ")
      .trim();
    const cleanPrefix = stripPunct(prefix);
    const cleanSuffix = stripPunct(suffix);

    const matchesRelaxed = (start) => {
      if (currentText.slice(start, start + original.length) !== original) return false;
      const textBefore = stripPunct(currentText.slice(Math.max(0, start - prefix.length - 24), start));
      const textAfter = stripPunct(currentText.slice(start + original.length, start + original.length + suffix.length + 24));
      const prefixOk = !cleanPrefix || textBefore.endsWith(cleanPrefix) || cleanPrefix.endsWith(textBefore);
      const suffixOk = !cleanSuffix || textAfter.startsWith(cleanSuffix) || cleanSuffix.startsWith(textAfter);
      return prefixOk && suffixOk;
    };

    const fallbackMatches = [];
    for (let start = currentText.indexOf(original); start !== -1; start = currentText.indexOf(original, start + 1)) {
      if (matchesRelaxed(start)) fallbackMatches.push(start);
    }

    if (fallbackMatches.length === 1) {
      return { start: fallbackMatches[0], end: fallbackMatches[0] + original.length, original };
    }

    if (fallbackMatches.length > 1) {
      const closestStart = hasDeclaredStart
        ? fallbackMatches.reduce((best, curr) => Math.abs(curr - declaredStart) < Math.abs(best - declaredStart) ? curr : best)
        : fallbackMatches[0];
      return { start: closestStart, end: closestStart + original.length, original };
    }

    const rawMatches = [];
    for (let start = currentText.indexOf(original); start !== -1; start = currentText.indexOf(original, start + 1)) {
      rawMatches.push(start);
    }

    if (rawMatches.length === 1) {
      return { start: rawMatches[0], end: rawMatches[0] + original.length, original };
    }

    if (rawMatches.length > 1) {
      const closestStart = hasDeclaredStart
        ? rawMatches.reduce((best, curr) => Math.abs(curr - declaredStart) < Math.abs(best - declaredStart) ? curr : best)
        : rawMatches[0];
      return { start: closestStart, end: closestStart + original.length, original };
    }

    return null;
  }

  function applyChatSuggestion(start, end, replacement, expectedText) {
    if (currentText.slice(Number(start), Number(end)) !== expectedText) {
      setStatus("suggestion could not be safely located in the current draft", "warn");
      return false;
    }
    const range = draftRange(start, end);
    if (!range) {
      return false;
    }
    tipTap.commands.focus();
    tipTap.view.dispatch(tipTap.state.tr.insertText(replacement, range.from, range.to));
    pullFromEditor();
    const sel = plainOffsetsToPmRange(tipTap.state.doc, start, Number(start) + replacement.length);
    tipTap.commands.setTextSelection(sel);
    workingDirty = true;
    persistActiveDraftSoon();
    setStatus("suggestion applied");
    return true;
  }

  function showSuggestionPreview(start, end, replacement = null) {
    if (!tipTap) return;
    refreshOverlay(tipTap, {
      baseline: currentText,
      currentPlain: currentText,
      highlight: { start: Number(start), end: Number(end), replacement },
      showDiffs: false,
    });
  }

  function clearSuggestionPreview() {
    syncOverlayFromState();
  }

  function markSuggestionReplaced(msgIndex, start, end, current, replacement, token = "") {
    const message = activeChat()?.messages?.[msgIndex];
    if (!message || message.role !== "assistant") return;
    if (!token) {
      console.warn("kindred: cannot mark suggestion replaced without its source token", { msgIndex });
      return;
    }
    message.content = message.content.replace(
      token,
      "[[replaced:" + current + "=>" + replacement + "]]"
    );
    renderChatThread();
    void persistChatsNow();
  }

  function parseTextAnchor(payload) {
    try {
      const anchor = JSON.parse(payload);
      return anchor && typeof anchor === "object" ? anchor : null;
    } catch {
      return null;
    }
  }

  function parseXmlTextAnchor(token, expectedTag) {
    const document = new DOMParser().parseFromString(token, "application/xml");
    if (document.querySelector("parsererror")) return null;
    const root = document.documentElement;
    if (root.tagName !== expectedTag) return null;
    const field = (name) => {
      const element = Array.from(root.children).find((child) => child.tagName === name);
      return element ? element.textContent : null;
    };
    return {
      start: root.getAttribute("start"),
      end: root.getAttribute("end"),
      original: field("original"),
      prefix: field("prefix"),
      suffix: field("suffix"),
      ...(expectedTag === "suggestion" ? { replacement: field("replacement") } : {}),
    };
  }

  function renderCoachReply(content, msgIndex) {
    const placeholders = createAnchorPlaceholders();
    const stashAnchor = (anchor, action, token) =>
      placeholders.stash(renderChatAnchor({
        anchor,
        kind: action === "suggest" ? "suggestion" : "mention",
        token,
      }, msgIndex, resolveTextAnchor, chatSuggestionDiffParts), token);
    const anchored = String(content || "")
      .replace(/<mention\b[\s\S]*?<\/mention>/gi, (token) => {
        const anchor = parseXmlTextAnchor(token, "mention");
        return anchor ? stashAnchor(anchor, "mention", token) : token;
      })
      .replace(/<suggestion\b[\s\S]*?<\/suggestion>/gi, (token) => {
        const anchor = parseXmlTextAnchor(token, "suggestion");
        return anchor && typeof anchor.replacement === "string"
          ? stashAnchor(anchor, "suggest", token)
          : token;
      })
      .replace(/\[{1,2}replaced:([^\]]*?)=>([\s\S]*?)\]{1,2}/g, (token, current, replacement) =>
        placeholders.stash(renderReplacedSuggestion(current, replacement, chatSuggestionDiffParts), token)
      );
    const html = renderMarkdown(anchored);
    return placeholders.restore(html);
  }

  function chatTitleFromMessage(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return store.DEFAULT_CHAT_TITLE || "New Chat";
    return clean.length > 56 ? `${clean.slice(0, 56).trimEnd()}...` : clean;
  }

  async function createChat({ initialDraft = "" } = {}) {
    if (!activeDraftId) return;
    const now = Date.now();
    const id =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `chat-${now}-${Math.random().toString(36).slice(2, 10)}`;
    const chat = {
      id,
      title: store.DEFAULT_CHAT_TITLE || "New Chat",
      lastBranch: currentBranchName || "main",
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    chatRecords = [chat, ...chatRecords];
    activeChatId = id;
    chatView = "thread";
    composerDraft = initialDraft;
    await persistChatsNow();
    syncRightPane({ stickChatBottom: true });
    if (!chatInput.disabled) chatInput.focus();
  }

  async function openChat(id) {
    const chat = chatRecords.find((c) => c.id === id);
    if (!chat) return;
    activeChatId = id;
    chat.lastBranch = currentBranchName || chat.lastBranch || "main";
    chat.updatedAt = Date.now();
    chatView = "thread";
    composerDraft = "";
    await persistChatsNow();
    syncRightPane({ stickChatBottom: true });
  }

  async function deleteChat(id) {
    const chat = chatRecords.find((c) => c.id === id);
    if (!chat) return;
    const ok = window.confirm(`Delete chat “${chat.title || "New Chat"}”?`);
    if (!ok) return;
    chatRecords = chatRecords.filter((c) => c.id !== id);
    if (activeChatId === id) {
      activeChatId = null;
      chatView = "list";
      composerDraft = "";
    }
    if (renamingChatId === id) renamingChatId = null;
    await persistChatsNow();
    syncRightPane();
  }

  async function finishChatRename(id, value, { cancel = false } = {}) {
    if (renamingChatId !== id) return;
    renamingChatId = null;
    const chat = chatRecords.find((c) => c.id === id);
    if (!chat) {
      renderChatList();
      return;
    }
    if (!cancel) {
      const trimmed = String(value ?? "").trim();
      chat.title = trimmed || store.DEFAULT_CHAT_TITLE || "New Chat";
      chat.updatedAt = Date.now();
      await persistChatsNow();
    }
    renderChatList();
    syncChatHeader();
  }

  function showChatList() {
    chatView = "list";
    composerDraft = "";
    syncRightPane();
  }

  function setPaneMode(next) {
    if (next !== "chat" && next !== "git") return;
    if (paneMode === next) {
      if (compactLayout.matches) activeWorkspace = next === "git" ? "history" : "chat";
      syncPaneModeTabs();
      syncWorkspaceNavigation();
      return;
    }
    paneMode = next;
    if (compactLayout.matches) activeWorkspace = next === "git" ? "history" : "chat";
    syncPaneModeTabs();
    syncWorkspaceNavigation();
    updateCommitBtn();
    syncRightPane({ stickChatBottom: paneMode === "chat" });
    syncOverlayFromState();
    if (paneMode === "git") {
      renderGitPane();
      void refreshWorkingDirty();
    }
    persistUiStateSoon();
  }

  paneModeCluster.addEventListener("click", (e) => {
    const tab = e.target.closest(".tab[data-pane]");
    if (!tab || !paneModeCluster.contains(tab)) return;
    setPaneMode(tab.dataset.pane);
  });

  function renderGitPane() {
    if (!activeDraftId) return;
    const branchRows = branches
      .map((name) => {
        const current = name === currentBranchName;
        const renaming =
          renamingGit?.kind === "branch" && renamingGit.key === name;
        const titleHtml = renaming
          ? `<input class="git-row-title-input" data-git="rename-input" value="${escapeHtml(name)}" aria-label="Branch name" />`
          : `<span class="git-row-title">${escapeHtml(name)}</span>`;
        const actions = current
          ? `<div class="git-row-actions">` +
            `<button type="button" class="btn btn-tertiary" data-git="sync"${gitBusy ? " disabled" : ""}>Sync</button>` +
            `</div>`
          : `<div class="git-row-actions">` +
            `<button type="button" class="btn btn-tertiary" data-git="merge" data-branch="${escapeHtml(name)}">Merge</button>` +
            `<button type="button" class="draft-item-delete" data-git="delete" data-branch="${escapeHtml(name)}" title="Delete branch" aria-label="Delete branch">×</button>` +
            `</div>`;
        return (
          `<div class="git-row${current ? " active" : ""}" role="listitem" data-git="checkout" data-branch="${escapeHtml(name)}">` +
          `<div class="git-row-body">` +
          titleHtml +
          `</div>${actions}</div>`
        );
      })
      .join("");
    gitBranchList.innerHTML =
      branchRows || `<p class="git-empty">No branches yet.</p>`;

    if (!commits.length) {
      gitDirtySection.hidden = true;
      gitDirtyModes.innerHTML = "";
      gitCommitList.innerHTML = `<p class="git-empty">No commits yet. Commit to create one.</p>`;
    } else {
      const atDirty = !viewingOid;
      const unresolved = unresolvedMergeConflictCount(currentHtml) > 0;
      const modesLocked =
        gitBusy || (!!pendingMerge && unresolved && !dirtyReviewing);
      const textActive = !dirtyReviewing && dirtyViewMode === "Text";
      const diffActive = !dirtyReviewing && dirtyViewMode === "Diff";
      const reviewActive = atDirty && dirtyReviewing;
      const reviewDisabled =
        modesLocked || !!viewingOid || (!workingDirty && !dirtyReviewing);
      const dirtyBtn = (label, action, active, disabled) =>
        `<button type="button" class="tab btn btn-secondary${active ? " active" : ""}" data-git="${action}" role="tab" aria-selected="${active ? "true" : "false"}"${disabled ? " disabled" : ""}>${label}</button>`;
      gitDirtySection.hidden = false;
      gitDirtyModes.innerHTML =
        dirtyBtn("Text", "dirty-text", textActive, modesLocked) +
        dirtyBtn("Diff", "dirty-diff", diffActive, modesLocked) +
        dirtyBtn("Review", "dirty-review", reviewActive, reviewDisabled);
      const dirtyRow =
        `<div class="git-row git-row-dirty${atDirty ? " active" : ""}" role="listitem" data-git="dirty">` +
        `<div class="git-row-body">` +
        `<span class="git-row-title">dirty</span>` +
        `</div></div>`;
      const commitRows = commits
        .slice()
        .reverse()
        .map((c) => {
          const active = viewingOid === c.oid ? " active" : "";
          const head = c.oid === headOid ? "head · " : "";
          const msg = (c.message || "").split("\n")[0];
          const isHead = c.oid === headOid;
          const renaming =
            renamingGit?.kind === "commit" && renamingGit.key === c.oid;
          const titleHtml = renaming
            ? `<input class="git-row-title-input" data-git="rename-input" value="${escapeHtml(msg)}" aria-label="Commit message" />`
            : `<span class="git-row-title">${escapeHtml(msg)}</span>`;
          const actions = isHead
            ? `<div class="git-row-actions">` +
              `<button type="button" class="btn btn-tertiary" data-git="reset"${gitBusy ? " disabled" : ""}>Reset</button>` +
              `</div>`
            : `<div class="git-row-actions">` +
              `<button type="button" class="btn btn-tertiary" data-git="restore" data-oid="${escapeHtml(c.oid)}"${gitBusy ? " disabled" : ""}>Restore</button>` +
              `</div>`;
          return (
            `<div class="git-row${active}" role="listitem" data-git="view" data-oid="${escapeHtml(c.oid)}">` +
            `<div class="git-row-body">` +
            titleHtml +
            `<span class="git-row-meta">${head}${escapeHtml(formatDraftTime(c.timestamp))}</span>` +
            `</div>${actions}</div>`
          );
        })
        .join("");
      gitCommitList.innerHTML = dirtyRow + commitRows;
    }
    gitNewBranchBtn.disabled = gitBusy || !commits.length;

    if (renamingGit) {
      const sel =
        renamingGit.kind === "branch"
          ? `#git-branch-list .git-row[data-branch="${CSS.escape(renamingGit.key)}"] .git-row-title-input`
          : `#git-commit-list .git-row[data-oid="${CSS.escape(renamingGit.key)}"] .git-row-title-input`;
      const input = gitPane.querySelector(sel);
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  async function runGit(fn) {
    if (!activeDraftId || gitBusy) return;
    gitBusy = true;
    gitPane.classList.add("is-busy");
    gitPane.setAttribute("aria-busy", "true");
    updateCommitBtn();
    try {
      await fn();
    } catch (err) {
      setStatus(String(err.message || err), "danger");
    } finally {
      gitBusy = false;
      gitPane.classList.remove("is-busy");
      gitPane.setAttribute("aria-busy", "false");
      updateCommitBtn();
      if (paneMode === "git") renderGitPane();
    }
  }

  async function manualCommit() {
    if (isViewingHistory()) {
      setStatus("restore this commit before committing");
      return;
    }
    // Dirty review: keep Dirty for any unresolved hunks, then commit clean HTML.
    if (dirtyReviewing) await leaveDirtyReview();
    await flushSaveTimer();
    const verb = hasConflict || pendingMerge ? "Merge" : "Commit";
    await store.saveWorkingTree(activeDraftId, snapshotState());
    const dirty = await store.isDirty(activeDraftId);
    if (!dirty && !pendingMerge) {
      workingDirty = false;
      updateCommitBtn();
      setStatus("nothing to commit");
      return;
    }
    const isFirstCommit = !headOid;
    const { oid } = await store.commitWorkingTree(activeDraftId, { verb });
    hasConflict = false;
    pendingMerge = null;
    dirtyReviewing = false;
    viewingOid = null;
    workingDirty = false;
    await refreshCommits();
    const wt = await store.readWorkingFiles(activeDraftId);
    await withViewAnchor(() => loadSnapshotState(wt, { historical: false }));
    setStatus("");
    await refreshDraftList();
    renamingGit = { kind: "commit", key: oid };
    updateCommitBtn();
    if (isFirstCommit) {
      void autoFileDraft(activeDraftId, { title: wt.title, text: store.htmlToPlain(wt.html) });
    }
  }

  commitBtn.addEventListener("click", () => {
    void runGit(manualCommit);
  });

  const importFileInput = document.createElement("input");
  importFileInput.type = "file";
  importFileInput.hidden = true;
  document.body.appendChild(importFileInput);

  function sanitizeDownloadBase(name) {
    const cleaned = String(name || "draft")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    return cleaned || "draft";
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function canOpenImportDialog() {
    if (converting || gitBusy || applyingHistory) return false;
    if (isViewingHistory()) return false;
    // Import replaces the doc (allowed during dirty review and live merges).
    return true;
  }

  async function importChosenFile(file) {
    if (!file) return;
    converting = true;
    updateCommitBtn();
    setStatus("importing...");
    let slowTimer = setTimeout(() => {
      setStatus("importing... please be patient, pandoc may be downloading...");
    }, 3000);
    try {
      if (pendingMerge && activeDraftId && store) {
        await flushSaveTimer();
        await store.resetToHead(activeDraftId);
        viewingOid = null;
        hasConflict = false;
        pendingMerge = null;
        dirtyReviewing = false;
        await refreshCommits();
      }
      const { importFileToHtml } = await loadPandocModule();
      const { invertHtmlColorsImport } = await import("./colorInvert.js");
      let html = stripKindredProtocol(await importFileToHtml(file));
      if (CONFIG.export.invertColorsForDarkMode) {
        html = invertHtmlColorsImport(html);
      }
      suppressEditorUpdate = true;
      try {
        setHtml(tipTap, html, { emitUpdate: false, source: "import" });
      } finally {
        suppressEditorUpdate = false;
      }
      // Replace buffer outright — pullFromEditor would merge into stale conflict markers.
      currentHtml = html || "<p></p>";
      currentText = getPlain(tipTap);
      dirtyReviewing = false;
      hasConflict = unresolvedMergeConflictCount(currentHtml) > 0;
      pendingMerge = null;
      syncDirtyBodyFromCurrent();
      await ensureDraftForText(currentText);
      await persistActiveDraftNow();
      syncOverlayFromState();
      syncRightPane();
      if (paneMode === "git") renderGitPane();
      updateCommitBtn();
      refreshStatusLeft();
      syncHeaderTitle();
      await refreshWorkingDirty();
      setStatus("");
    } catch (err) {
      console.error(err);
      setStatus(String(err.message || err), "danger");
    } finally {
      converting = false;
      updateCommitBtn();
      clearTimeout(slowTimer);
    }
  }

  function promptGoogleDocsSignIn() {
    window.open("/api/google-docs/oauth/start", "google-docs-oauth", "popup,width=560,height=720");
    setStatus("sign in to Google Docs, then sync again");
  }

  async function pullGoogleDocument({
    clearPendingTransactions = true,
    syncState = googleDocsSync,
    generation = googleDocsSyncGeneration,
    allowGitBusy = false,
  } = {}) {
    if (
      converting ||
      (gitBusy && !allowGitBusy) ||
      applyingHistory ||
      isViewingHistory() ||
      !syncState ||
      !isCurrentGoogleDocsSync(syncState, generation)
    ) return false;
    converting = true;
    googleDocsPulling = true;
    updateCommitBtn();
    setStatus("pulling Google Doc...");
    let notice = null;
    try {
      const pulled = await pullGoogleDocumentFromApi(syncState.documentId);
      if (!isCurrentGoogleDocsSync(syncState, generation)) return;
      const html = pulled.html;
      const merge = clearPendingTransactions ? null : mergePendingEditsIntoGoogleDocsPull(html, pulled.revisionId);
      notice = merge?.notice ?? null;
      const merged = merge?.merged === true;
      if (!merged) {
        suppressEditorUpdate = true;
        try {
          setHtml(tipTap, html, {
            emitUpdate: false,
            source: "google-docs-pull",
            preserveSelection: true,
          });
        } finally {
          suppressEditorUpdate = false;
        }
        googleDocsQueue.clear();
        googleDocsJournal.reset();
      }
      window.dispatchEvent(new CustomEvent("kindred:google-docs-pulled", {
        detail: {
          proseMirrorDocument: tipTap.getJSON(),
          positionMap: buildProseMirrorToGoogleDocsPositionMap(tipTap.state.doc).entries,
          revisionId: pulled.revisionId,
        },
      }));
      googleDocsSync = {
        documentId: syncState.documentId,
        revisionId: pulled.revisionId,
      };
      googleDocsPullRequired = false;
      assertGoogleDocsCompatibilityConfig(googleDocsSync);
      currentHtml = merged ? getHtml(tipTap) : html;
      currentText = getPlain(tipTap);
      dirtyReviewing = false;
      hasConflict = false;
      pendingMerge = null;
      syncDirtyBodyFromCurrent();
      await ensureDraftForText(currentText || " ");
      await persistActiveDraftNow();
      syncOverlayFromState();
      syncRightPane();
      if (paneMode === "git") renderGitPane();
      refreshStatusLeft();
      syncHeaderTitle();
      await refreshWorkingDirty();
      setStatus(notice ?? "", notice ? "warn" : "");
      return true;
    } catch (err) {
      if (!isCurrentGoogleDocsSync(syncState, generation)) return false;
      console.error(err);
      if (needsGoogleDocsAuthentication(err)) {
        promptGoogleDocsSignIn();
        return false;
      }
      setGoogleDocsSyncError(err);
      return false;
    } finally {
      googleDocsPulling = false;
      converting = false;
      updateCommitBtn();
    }
  }

  function mergePendingEditsIntoGoogleDocsPull(html, revisionId) {
    if (!googleDocsQueue.size) return null;
    const report = (event, detail) => reportGoogleDocsSync(event, { ...googleDocsSyncState(), ...detail });
    suppressEditorUpdate = true;
    let merge;
    try {
      merge = mergePendingEditsIntoPull({
        editor: tipTap,
        journal: googleDocsJournal,
        queue: googleDocsQueue,
        targetDoc: htmlToEditorDoc(tipTap, html),
        report,
      });
    } catch (err) {
      console.error("[gdocsSync] merging pending edits into the pulled Google Doc threw; the pull replaces them", err);
      merge = { status: "fallback", reason: `merge-threw: ${err.message}`, discarded: googleDocsQueue.entries() };
    } finally {
      suppressEditorUpdate = false;
    }
    if (merge.status === "fallback") {
      console.warn(`[gdocsSync] could not merge ${merge.discarded.length} pending edit(s) into the pulled Google Doc (${merge.reason}); the pull replaces them`);
      settleGoogleDocsTransactions(merge.discarded, revisionId, { dropped: true, reason: merge.reason });
      return {
        merged: false,
        notice: `google doc changed; ${pluralize(merge.discarded.length, "local edit")} could not be merged and ${merge.discarded.length === 1 ? "was" : "were"} discarded`,
      };
    }
    const dropped = merge.dropped ?? [];
    if (!dropped.length) return { merged: true };
    console.warn(`[gdocsSync] ${dropped.length} local edit(s) overlapped remote changes and were dropped`);
    settleGoogleDocsTransactions(dropped, revisionId, { dropped: true, reason: "overlaps-remote-change" });
    return {
      merged: true,
      notice: `${pluralize(dropped.length, "local edit")} overlapped remote changes in the google doc and ${dropped.length === 1 ? "was" : "were"} dropped`,
    };
  }

  function openImportDialog() {
    if (!canOpenImportDialog()) return;
    importFileInput.value = "";
    importFileInput.click();
  }

  editor.addEventListener("dblclick", (e) => {
    if (hasExportableBody() || !canOpenImportDialog()) return;
    e.preventDefault();
    openImportDialog();
  });

  importFileInput.addEventListener("change", () => {
    const file = importFileInput.files && importFileInput.files[0];
    importFileInput.value = "";
    if (!file) return;
    void importChosenFile(file);
  });

  importBtn.addEventListener("click", () => {
    openImportDialog();
  });

  async function syncGoogleDocumentFromLink(link, { createDraftIfNeeded = false } = {}) {
    const documentId = googleDocumentIdFromUrl(link);
    if (!documentId) throw new Error("Paste a Google Docs link");
    if (!activeDraftId && createDraftIfNeeded) {
      await createDraft("");
      syncRightPane({ stickChatBottom: true });
      updateCommitBtn();
    }
    if (!activeDraftId) return;
    await store.setBranchSync(activeDraftId, currentBranchName, documentId);
    replaceGoogleDocsSync({ documentId, revisionId: null });
    const pulled = await pullGoogleDocument({ allowGitBusy: true });
    if (!pulled) return;
    const response = await fetch(`/api/google-docs/title?documentId=${encodeURIComponent(documentId)}`);
    const title = response.ok ? (await response.json()).title : "";
    setStatus(`syncing to ${title ? `"${title}"` : "Google Docs"}`);
  }

  async function syncNewGoogleDocument(existingDocumentId) {
    if (isViewingHistory()) {
      setStatus("return to the working draft before creating a google doc", "warn");
      return;
    }
    const doc = tipTap.state.doc;
    const problems = initialGoogleDocsPushProblems(doc);
    if (problems.length) {
      console.warn("[gdocsSync] new doc blocked by unsupported content", problems);
      setStatus(`can't copy ${problems.join(", ")} to a new google doc yet`, "warn");
      return;
    }
    if (existingDocumentId && !window.confirm(
      "This branch already syncs to a Google Doc. Create a new doc and sync to it instead? The old doc stays untouched.",
    )) return;

    const title = activeDraftDisplayTitle() || "Untitled";
    console.info("[gdocsSync] creating google doc", { title, branch: currentBranchName, previousDocumentId: existingDocumentId ?? null });
    setStatus("creating google doc...");
    let created;
    try {
      created = await createGoogleDocument(title);
    } catch (err) {
      if (!needsGoogleDocsAuthentication(err)) throw err;
      promptGoogleDocsSignIn();
      return;
    }
    const documentUrl = `https://docs.google.com/document/d/${created.documentId}/edit`;
    setStatus("copying draft to google doc...");
    setEditorEditable(false);
    let syncState;
    try {
      syncState = await pushGoogleDocument(doc, { documentId: created.documentId, revisionId: created.revisionId });
    } catch (err) {
      console.error("[gdocsSync] copy to new google doc failed; blank doc left at", documentUrl, err);
      throw new Error(`could not copy draft to the new google doc: ${err.message || err}`);
    } finally {
      setEditorEditable(true);
    }
    await store.setBranchSync(activeDraftId, currentBranchName, created.documentId);
    replaceGoogleDocsSync(syncState);
    console.info("[gdocsSync] new google doc linked", { documentId: created.documentId, revisionId: syncState.revisionId, url: documentUrl });
    setStatus(`syncing to "${created.title || title}"`);
  }

  async function syncCurrentBranch() {
    const target = await store.getBranchSync(activeDraftId, currentBranchName);
    const currentLink = target?.documentId
      ? `https://docs.google.com/document/d/${target.documentId}/edit`
      : "";
    const link = window.prompt('Paste Google Docs link for this branch, or type "new" to create one:', currentLink);
    if (link == null) return;
    if (!link.trim()) {
      await store.setBranchSync(activeDraftId, currentBranchName, null);
      replaceGoogleDocsSync(null);
      setStatus("google docs sync disabled for this branch");
      return;
    }
    if (link.trim().toLowerCase() === "new") {
      await syncNewGoogleDocument(target?.documentId);
      return;
    }
    await syncGoogleDocumentFromLink(link);
  }

  async function exportDraft(formatId = CONFIG.export.defaultFormat) {
    if (exportBtn.disabled) return;
    setExportMenuOpen(false);
    converting = true;
    updateCommitBtn();
    setStatus("exporting...");
    try {
      if (!isViewingHistory()) {
        pullFromEditor();
        syncDirtyBodyFromCurrent();
      }
      const exportHtml = htmlForExport(formatId);
      const embeddedHtml = await store.embedAssetImagesForExport(
        activeDraftId,
        exportHtml,
        viewingOid,
      );
      const styledDiff =
        wantsStyledDiffExport(CONFIG, dirtyViewMode, formatId) &&
        hasDiffMarkers(embeddedHtml);
      const exportPlain = store.htmlToPlain(embeddedHtml);
      if (!(exportPlain || "") && embeddedHtml === "<p></p>") {
        setStatus("nothing to export", "warn");
        return;
      }
      const viewedCommit = commits.find((c) => c.oid === viewingOid);
      const commitSubject = (viewedCommit?.message || "").split("\n")[0];
      const docTitle =
        activeDraftDisplayTitle() ||
        store.titleFromText(embeddedHtml || dirtyHtml || dirtyText || "");
      const base = sanitizeDownloadBase(
        viewedCommit
          ? styledDiff && docTitle
            ? `${docTitle} - ${commitSubject}`
            : commitSubject
          : docTitle,
      );
      let slowTimer = setTimeout(() => {
        setStatus("exporting... please be patient, pandoc may be downloading...");
      }, 3000);
      const { htmlToExportBlob } = await loadPandocModule();
      const { blob, format } = await htmlToExportBlob(
        embeddedHtml,
        formatId || CONFIG.export.defaultFormat,
        { styledDiff },
      );
      clearTimeout(slowTimer);
      setStatus("exporting...");
      downloadBlob(blob, `${styledDiff ? "Diff of " : ""}${base}.${format.ext}`);
      setStatus("");
    } catch (err) {
      console.error(err);
      setStatus(String(err.message || err), "danger");
    } finally {
      converting = false;
      updateCommitBtn();
    }
  }

  for (const format of EXPORT_FORMATS) {
    const item = document.createElement("button");
    item.type = "button";
    item.role = "menuitem";
    item.dataset.format = format.id;
    item.textContent = format.label;
    exportMenu.appendChild(item);

    const transferItem = item.cloneNode(true);
    transferExportFormats.appendChild(transferItem);
  }

  exportBtn.addEventListener("click", () => {
    void exportDraft();
  });

  exportMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (exportMenuBtn.disabled) return;
    setExportMenuOpen(exportMenu.hidden);
  });

  exportMenu.addEventListener("click", (e) => {
    const item = e.target.closest("button[data-format]");
    if (!item || !exportMenu.contains(item)) return;
    void exportDraft(item.dataset.format);
  });

  transferMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setTransferMenuOpen(transferMenu.hidden);
    if (!transferMenu.hidden) {
      transferMenu.querySelector("button:not(:disabled)")?.focus();
    }
  });

  transferFormatsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setTransferFormatsOpen(transferExportFormats.hidden);
    if (!transferExportFormats.hidden) {
      transferExportFormats.querySelector("button:not(:disabled)")?.focus();
    }
  });

  transferMenu.addEventListener("click", (e) => {
    const format = e.target.closest("button[data-format]");
    if (format && !format.disabled && transferExportFormats.contains(format)) {
      setTransferMenuOpen(false);
      void exportDraft(format.dataset.format);
      return;
    }
    const item = e.target.closest("button[data-transfer-action]");
    if (!item || item.disabled) return;
    setTransferMenuOpen(false);
    if (item.dataset.transferAction === "import") openImportDialog();
    else void exportDraft();
  });

  document.addEventListener("click", (e) => {
    if (!transferMenu.hidden && !transferControls.contains(e.target)) {
      setTransferMenuOpen(false);
    }
    if (exportMenu.hidden) return;
    if (exportControls.contains(e.target)) return;
    setExportMenuOpen(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !transferExportFormats.hidden) {
      e.stopPropagation();
      setTransferFormatsOpen(false);
      transferFormatsBtn.focus();
      return;
    }
    if (e.key === "Escape" && !transferMenu.hidden) {
      setTransferMenuOpen(false);
      transferMenuBtn.focus();
    }
    if (e.key === "Escape" && !exportMenu.hidden) {
      setExportMenuOpen(false);
    }
  });

  async function switchBranch(name) {
    if (!activeDraftId || name === currentBranchName) return;
    await flushSaveTimer();
    const wtFlags = await store.readWorkingFiles(activeDraftId);
    const abortingMerge = isActiveMerge({
      pendingMerge: wtFlags.pendingMerge,
      hasConflict: wtFlags.hasConflict,
      text: wtFlags.text,
    });
    let wt;
    if (abortingMerge) {
      const ok = window.confirm(
        "Abort the merge and discard uncommitted edits to switch branches?"
      );
      if (!ok) return;
      wt = await store.checkoutBranch(activeDraftId, name, { force: true });
    } else {
      try {
        wt = await store.checkoutBranch(activeDraftId, name, { force: false });
      } catch (err) {
        if (err && err.code === "CHECKOUT_CONFLICT") {
          const ok = window.confirm(
            "Local changes would be overwritten. Discard uncommitted edits and switch?"
          );
          if (!ok) return;
          wt = await store.checkoutBranch(activeDraftId, name, { force: true });
        } else {
          throw err;
        }
      }
    }
    viewingOid = null;
    hasConflict = false;
    pendingMerge = null;
    await refreshCommits();
    loadSnapshotState(wt, { historical: false });
    await refreshDraftList();
    renderGitPane();
    await refreshWorkingDirty();
    tipTap?.commands.focus();
  }

  async function createBranchAuto() {
    const name = store.nextSequentialName("branch", branches);
    await store.createBranch(activeDraftId, name, { checkout: true });
    viewingOid = null;
    await refreshCommits();
    const wt = await store.readWorkingFiles(activeDraftId);
    loadSnapshotState(wt, { historical: false });
    await refreshDraftList();
    renamingGit = { kind: "branch", key: name };
    await refreshWorkingDirty();
  }

  function startGitRename(kind, key) {
    if (!key) return;
    if (kind === "commit" && key !== headOid) return;
    renamingGit = { kind, key };
    renderGitPane();
  }

  async function finishGitRename(value, { cancel = false } = {}) {
    const current = renamingGit;
    if (!current) return;
    renamingGit = null;
    const trimmed = String(value ?? "").trim();
    if (cancel || !trimmed) {
      renderGitPane();
      focusEditorSoon();
      return;
    }
    try {
      if (current.kind === "commit") {
        if (current.key !== headOid) {
          renderGitPane();
          focusEditorSoon();
          return;
        }
        const head = commits.find((c) => c.oid === current.key);
        const prevMsg = (head?.message || "").split("\n")[0];
        if (trimmed !== prevMsg) {
          const { oid, previousOid } = await store.amendCommitMessage(
            activeDraftId,
            trimmed
          );
          if (viewingOid === previousOid) viewingOid = oid;
          await refreshCommits();
        }
      } else if (current.kind === "branch") {
        if (trimmed !== current.key) {
          await store.renameBranch(activeDraftId, current.key, trimmed);
          await refreshCommits();
          await refreshDraftList();
        }
      }
    } catch (err) {
      setStatus(String(err.message || err), "danger");
      await refreshCommits();
      await refreshDraftList();
    }
    renderGitPane();
    await refreshWorkingDirty();
    refreshStatusLeft();
    focusEditorSoon();
  }

  async function mergeIntoCurrent(name) {
    await flushSaveTimer();
    const result = await store.mergeBranch(activeDraftId, name);
    viewingOid = null;
    paneMode = "git";
    if (compactLayout.matches) activeWorkspace = "history";
    loadSnapshotState(result.state, { historical: false });
    await refreshDraftList();
    syncPaneModeTabs();
    syncRightPane();
    renderGitPane();
    await refreshWorkingDirty();
  }

  async function deleteBranchNamed(name) {
    const ok = window.confirm(`Delete branch “${name}”?`);
    if (!ok) return;
    await store.deleteBranch(activeDraftId, name);
    await refreshCommits();
    await refreshDraftList();
    renderGitPane();
  }

  async function exitToDirty() {
    if (!viewingOid) return;
    await flushSaveTimer();
    viewingOid = null;
    activeCommitIndex = commits.length ? commits.length - 1 : -1;
    const wt = await store.readWorkingFiles(activeDraftId);
    loadSnapshotState(wt, { historical: false });
    await refreshWorkingDirty();
    renderGitPane();
    persistUiStateSoon();
  }

  async function viewCommitOid(oid) {
    await flushSaveTimer();
    const idx = commits.findIndex((c) => c.oid === oid);
    if (idx < 0) return;
    if (!isViewingHistory()) {
      await loadHtmlDiff();
      dirtyViewMode = "Diff";
    }
    viewingOid = oid;
    activeCommitIndex = idx;
    const [snap, prev] = await Promise.all([
      store.readAtCommit(activeDraftId, oid),
      previousCommitSnap(idx),
    ]);
    loadSnapshotState(snap, {
      historical: true,
      historyBaseline: prev.plain,
      historyBaselineHtml: prev.html,
    });
    renderGitPane();
    updateCommitBtn();
    persistUiStateSoon();
  }

  async function restoreCommitOid(oid) {
    if (!oid || oid === headOid) return;
    await flushSaveTimer();
    const dirty = await store.isDirty(activeDraftId);
    const wtFlags = await store.readWorkingFiles(activeDraftId);
    const abortingMerge = isActiveMerge({
      pendingMerge: wtFlags.pendingMerge,
      hasConflict: wtFlags.hasConflict,
      text: wtFlags.text,
    });
    const ok = window.confirm(
      abortingMerge
        ? "Abort the merge and restore this commit into the working tree?"
        : dirty
          ? "Discard uncommitted edits and restore this commit into the working tree?"
          : "Restore this commit into the working tree?"
    );
    if (!ok) return;
    await store.restoreCommitToWorkingTree(activeDraftId, oid);
    viewingOid = null;
    hasConflict = false;
    pendingMerge = null;
    const wt = await store.readWorkingFiles(activeDraftId);
    await refreshCommits();
    activeCommitIndex = commits.length - 1;
    loadSnapshotState(wt, {
      historical: false,
      syncGoogleDocs: true,
      source: "git-restore",
    });
    setStatus("restored into working tree");
    await refreshDraftList();
    renderGitPane();
    await refreshWorkingDirty();
  }

  async function resetToHeadCommit() {
    await flushSaveTimer();
    const dirty = await store.isDirty(activeDraftId);
    const wtFlags = await store.readWorkingFiles(activeDraftId);
    const abortingMerge = isActiveMerge({
      pendingMerge: wtFlags.pendingMerge,
      hasConflict: wtFlags.hasConflict,
      text: wtFlags.text,
    });
    if (dirty || abortingMerge) {
      const ok = window.confirm(
        abortingMerge
          ? "Abort the merge and discard uncommitted edits?"
          : "Discard uncommitted edits and reset to HEAD?"
      );
      if (!ok) return;
    }
    const wt = await store.resetToHead(activeDraftId);
    viewingOid = null;
    hasConflict = false;
    pendingMerge = null;
    await refreshCommits();
    activeCommitIndex = commits.length - 1;
    loadSnapshotState(wt, {
      historical: false,
      syncGoogleDocs: true,
      source: "git-reset",
    });
    await refreshDraftList();
    syncPaneModeTabs();
    syncRightPane();
    renderGitPane();
    await refreshWorkingDirty();
  }

  gitNewBranchBtn.addEventListener("click", () => {
    runGit(createBranchAuto);
  });

  gitPane.addEventListener("click", (e) => {
    if (e.target.closest(".git-row-title-input")) return;
    const actionEl = e.target.closest("[data-git]");
    if (!actionEl || !gitPane.contains(actionEl)) return;
    const action = actionEl.dataset.git;
    e.preventDefault();
    e.stopPropagation();
    if (action === "rename-input") return;
    if (action === "checkout") {
      runGit(() => switchBranch(actionEl.dataset.branch));
    } else if (action === "merge") {
      runGit(() => mergeIntoCurrent(actionEl.dataset.branch));
    } else if (action === "sync") {
      runGit(syncCurrentBranch);
    } else if (action === "delete") {
      runGit(() => deleteBranchNamed(actionEl.dataset.branch));
    } else if (action === "dirty") {
      runGit(exitToDirty);
    } else if (action === "dirty-text") {
      runGit(() => setDirtyEditView("Text"));
    } else if (action === "dirty-diff") {
      runGit(() => setDirtyEditView("Diff"));
    } else if (action === "dirty-review") {
      runGit(enterDirtyReview);
    } else if (action === "view") {
      runGit(() => viewCommitOid(actionEl.dataset.oid));
    } else if (action === "restore") {
      runGit(() => restoreCommitOid(actionEl.dataset.oid));
    } else if (action === "reset") {
      runGit(resetToHeadCommit);
    }
  });

  gitPane.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".git-row-title-input")) return;
    if (e.target.closest(".git-row-actions")) return;
    const branchRow = e.target.closest("#git-branch-list .git-row[data-branch]");
    if (branchRow) {
      e.preventDefault();
      startGitRename("branch", branchRow.dataset.branch);
      return;
    }
    const commitRow = e.target.closest('#git-commit-list .git-row[data-git="view"]');
    if (commitRow && commitRow.dataset.oid === headOid) {
      e.preventDefault();
      startGitRename("commit", commitRow.dataset.oid);
    }
  });
  bindLongPress(gitPane, (e) => {
    if (e.target.closest(".git-row-title-input") || e.target.closest(".git-row-actions")) return false;
    const branchRow = e.target.closest("#git-branch-list .git-row[data-branch]");
    if (branchRow) {
      startGitRename("branch", branchRow.dataset.branch);
      return true;
    }
    const commitRow = e.target.closest('#git-commit-list .git-row[data-git="view"]');
    if (commitRow && commitRow.dataset.oid === headOid) {
      startGitRename("commit", commitRow.dataset.oid);
      return true;
    }
    return false;
  });

  gitPane.addEventListener("keydown", (e) => {
    const input = e.target.closest(".git-row-title-input");
    if (!input) return;
    if (e.key === "Enter") {
      e.preventDefault();
      finishGitRename(input.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finishGitRename(input.value, { cancel: true });
    }
  });

  gitPane.addEventListener("focusout", (e) => {
    const input = e.target.closest(".git-row-title-input");
    if (!input || !renamingGit) return;
    setTimeout(() => {
      // Ignore remounts: renderGitPane destroys the focused input and focusout would
      // clear renamingGit even though a new rename input was just focused.
      if (!renamingGit || !input.isConnected) return;
      if (document.activeElement !== input) {
        finishGitRename(input.value);
      }
    }, 0);
  });

  async function readChatStream(res, onDelta = null, onThinkingDelta = null) {
    if (!res.body) {
      throw new Error(res.statusText || "Chat failed");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let doneEvent = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          throw new Error("Invalid chat event from server");
        }
        if (event.type === "thinking_delta") {
          if (typeof onThinkingDelta === "function") onThinkingDelta(String(event.delta || ""));
        } else if (event.type === "delta") {
          if (typeof onDelta === "function") onDelta(String(event.delta || ""));
        } else if (event.type === "done") {
          doneEvent = event;
        } else if (event.type === "error") {
          throw new Error(event.detail || "Chat failed");
        }
      }
    }
    if (!doneEvent) {
      throw new Error("Chat ended without a reply");
    }
    return doneEvent;
  }

  function apiContent(text, sentComments = []) {
    if (!sentComments.length) return text;
    const lines = sentComments.map((c) => `- On "${c.quote}": ${c.note}`);
    return [text, `Comments on your earlier replies:\n${lines.join("\n")}`].filter(Boolean).join("\n\n");
  }

  function apiMessagesFromChat(messages) {
    return (messages || [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant"))
      .map((m) => ({ role: m.role, content: apiContent(m.content || "", m.sentComments) }));
  }

  function forEachChatComment(chat, callback) {
    chat.messages.forEach((m) => (m.comments || []).forEach(callback));
  }

  async function sendChat({ retryUserIndex = null, overrideText = null } = {}) {
    if (!canUseComposer()) return;
    if (isEmptyChatList()) {
      console.info("kindred: first message with no chats; creating a new chat");
      await createChat({ initialDraft: chatInput?.value || composerDraft || "" });
      if (!canUseComposer()) return;
    }
    const chat = activeChat();
    if (!chat) return;

    const targetChatId = chat.id;
    const isViewingThisChat = () =>
      paneMode === "chat" && chatView === "thread" && activeChatId === targetChatId;

    const isRetrying = Number.isInteger(retryUserIndex);
    const source = isRetrying ? chat.messages?.[retryUserIndex] : null;
    if (isRetrying && (!source || source.role !== "user")) return;
    const typedText = String(
      isRetrying ? (overrideText ?? source.content) : (chatInput?.value || composerDraft || "")
    ).trim();
    const commentsOnly = !typedText && !isRetrying && pendingChatComments(chat).length > 0;
    const text = commentsOnly ? "Please respond to the comments" : typedText;
    if (!text) return;

    pullFromEditor();
    const draftText = tipTap ? getPlain(tipTap) : currentText || "";
    const selection = caretSelectionOffsets();

    let priorMessages = [];
    let sentComments = [];
    if (isRetrying) {
      priorMessages = chat.messages.slice(0, retryUserIndex);
      chat.messages = [
        ...priorMessages,
        { role: "user", content: text, ...(source.sentComments && { sentComments: source.sentComments }) },
        { role: "assistant", content: "", thinking: "" },
      ];
      sentComments = source.sentComments || [];
      forEachChatComment(chat, (c) => {
        if (c.replyIndex > retryUserIndex + 1) c.replyIndex = null;
      });
    } else {
      priorMessages = chat.messages;
      const pending = pendingChatComments(chat);
      sentComments = pending.map(({ quote, note }) => ({ quote, note }));
      chat.messages.push(
        { role: "user", content: text, ...(sentComments.length && { sentComments }) },
        { role: "assistant", content: "", thinking: "" }
      );
      pending.forEach((c) => {
        c.replyIndex = chat.messages.length - 1;
      });
    }
    const replyIndex = chat.messages.length - 1;

    if (
      !chat.messages.some((m) => m.role === "user" && m.content !== text) &&
      (!chat.title || chat.title === (store.DEFAULT_CHAT_TITLE || "New Chat"))
    ) {
      chat.title = chatTitleFromMessage(text);
    }
    chat.lastBranch = currentBranchName || chat.lastBranch || "main";
    chat.updatedAt = Date.now();
    composerDraft = "";
    clearChatEdit();
    if (chatInput) {
      chatInput.value = "";
      resizeTextarea(chatInput);
    }
    setFollowChatStream(true);
    renderChatThread({ stickBottom: true });
    syncChatComposer();

    chatBusy = true;
    syncChatComposer();
    let streamingReply = null;
    let useStandardRenderer = false;
    let pendingScroll = null;
    const renderStandardReply = () => {
      if (isViewingThisChat()) renderChatThread({ stickBottom: followChatStream });
    };
    const showTextDelta = (pendingReply, delta) => {
      if (useStandardRenderer) {
        streamingReply = null;
        renderStandardReply();
        return;
      }
      if (!isViewingThisChat()) {
        streamingReply = null;
        return;
      }
      const body = feedbackEl.querySelector(".chat-msg.assistant:last-child .chat-msg-body");
      if (!body) {
        renderStandardReply();
        return;
      }
      try {
        if (!streamingReply || streamingReply.body !== body) {
          [...body.childNodes].forEach((node) => {
            if (!node.classList?.contains("chat-thinking")) node.remove();
          });
          streamingReply = {
            body,
            parser: createChatMarkdownStream(body, {
              parseAnchor: (token, kind) => {
                const anchor = parseXmlTextAnchor(token, kind);
                return anchor && (!kind.includes("suggestion") || typeof anchor.replacement === "string")
                  ? anchor : null;
              },
              renderAnchor: (anchor) => renderChatAnchor(anchor, chat.messages.length - 1, resolveTextAnchor, chatSuggestionDiffParts),
            }),
          };
          streamingReply.parser.write(pendingReply.content);
        } else {
          streamingReply.parser.write(delta);
        }
      } catch (error) {
        console.warn("Chat streaming Markdown fell back to the standard renderer", error);
        useStandardRenderer = true;
        streamingReply = null;
        renderStandardReply();
        return;
      }
      if (pendingScroll === null) {
        pendingScroll = requestAnimationFrame(() => {
          pendingScroll = null;
          if (followChatStream && isViewingThisChat()) feedbackEl.scrollTop = feedbackEl.scrollHeight;
        });
      }
    };
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: DEFAULT_MODEL,
          messages: apiMessagesFromChat(priorMessages),
          message: apiContent(text, sentComments),
          draft_text: draftText,
          selection,
          conflict_context: mergeConflictContext(),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const detail = data.detail;
        throw new Error(
          typeof detail === "string" ? detail : res.statusText || "Chat failed"
        );
      }
      const pendingReply = chat.messages[chat.messages.length - 1];
      const data = await readChatStream(
        res,
        (delta) => {
          pendingReply.content += delta;
          showTextDelta(pendingReply, delta);
        },
        (thinkingDelta) => {
          pendingReply.thinking = (pendingReply.thinking || "") + thinkingDelta;
          useStandardRenderer = true;
          streamingReply = null;
          renderStandardReply();
        }
      );
      const reply = String(data.reply || "");
      const cost = Number(data.cost) || 0;
      if (data.model) activeModel = data.model;
      pendingReply.content = reply || pendingReply.content;
      if (data.reasoning_summary) {
        pendingReply.thinking = data.reasoning_summary;
      }
      if (!pendingReply.thinking) delete pendingReply.thinking;
      chat.lastBranch = currentBranchName || chat.lastBranch || "main";
      chat.updatedAt = Date.now();
      draftCost += cost;
      updateMeta();
      setStatus("");

      if (isViewingThisChat()) {
        renderChatThread({ stickBottom: followChatStream });
      } else if (paneMode === "chat" && chatView === "list") {
        renderChatList();
      }
      await persistChatsNow();
    } catch (err) {
      chat.messages.pop();
      if (!isRetrying) {
        chat.messages.pop();
        forEachChatComment(chat, (c) => {
          if (c.replyIndex === replyIndex) c.replyIndex = null;
        });
      }
      if (isViewingThisChat()) {
        renderChatThread({ stickBottom: true });
        setStatus(String(err.message || err), "danger");
      }
      await persistChatsNow();
    } finally {
      if (pendingScroll !== null) cancelAnimationFrame(pendingScroll);
      chatBusy = false;
      syncChatComposer();
    }
  }

  newChatBtn?.addEventListener("click", () => {
    void createChat();
  });

  chatBackBtn?.addEventListener("click", () => {
    showChatList();
  });

  chatListEl?.addEventListener("click", (e) => {
    const item = e.target.closest(".draft-item");
    if (!item || !chatListEl.contains(item)) return;
    const id = item.dataset.id;
    const actionEl = e.target.closest("[data-action]");
    const action = actionEl?.dataset.action;
    if (action === "delete") {
      e.preventDefault();
      e.stopPropagation();
      void deleteChat(id);
      return;
    }
    if (action === "rename-input") return;
    void openChat(id);
  });

  chatListEl?.addEventListener("contextmenu", (e) => {
    const item = e.target.closest(".draft-item");
    if (!item || !chatListEl.contains(item)) return;
    if (e.target.closest("[data-action='delete']")) return;
    if (e.target.closest(".draft-item-title-input")) return;
    e.preventDefault();
    renamingChatId = item.dataset.id;
    renderChatList();
  });
  bindLongPress(chatListEl, (e) => {
    const item = e.target.closest(".draft-item");
    if (!item || e.target.closest("[data-action='delete']") || e.target.closest(".draft-item-title-input")) return false;
    renamingChatId = item.dataset.id;
    renderChatList();
    return true;
  });

  chatListEl?.addEventListener("keydown", (e) => {
    const input = e.target.closest(".draft-item-title-input");
    if (!input || !chatListEl.contains(input)) return;
    const item = input.closest(".draft-item");
    const id = item?.dataset.id;
    if (!id) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void finishChatRename(id, input.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      void finishChatRename(id, input.value, { cancel: true });
    }
  });

  chatListEl?.addEventListener("focusout", (e) => {
    const input = e.target.closest(".draft-item-title-input");
    if (!input || !chatListEl.contains(input)) return;
    const item = input.closest(".draft-item");
    const id = item?.dataset.id;
    if (!id || renamingChatId !== id) return;
    setTimeout(() => {
      if (renamingChatId === id) {
        void finishChatRename(id, input.value);
      }
    }, 0);
  });

  chatComposer.addEventListener("submit", (e) => {
    e.preventDefault();
    void sendChat();
  });

  feedbackEl.addEventListener("click", (e) => {
    const button = e.target.closest("[data-chat-action]");
    if (!button || !feedbackEl.contains(button)) return;

    const action = button.dataset.chatAction;
    const msgIndex = Number(button.dataset.msgIndex);
    const anchor = button.dataset.anchor
      ? parseTextAnchor(decodeURIComponent(button.dataset.anchor))
      : null;
    const location = anchor ? resolveTextAnchor(anchor) : null;

    if (action === "toggle-thinking") {
      toggleThinking(msgIndex);
      return;
    }

    if (["mention", "current", "suggest"].includes(action) && !location) {
      setStatus("suggestion could not be safely located in the current draft", "warn");
      return;
    }
    if (action === "mention" || action === "current") {
      mentionDraftRange(location.start, location.end);
    } else if (action === "suggest") {
      const current = location.original;
      const replacement = button.dataset.replacement || "";
      const replaced = applyChatSuggestion(
        location.start,
        location.end,
        replacement,
        location.original
      );
      if (replaced) {
        markSuggestionReplaced(
          Number(button.dataset.msgIndex),
          location.start,
          location.end,
          current,
          replacement,
          decodeURIComponent(button.dataset.suggestionToken || "")
        );
      }
    }
  });

  function previewChatAnchor(button) {
    const anchor = button.dataset.anchor
      ? parseTextAnchor(decodeURIComponent(button.dataset.anchor))
      : null;
    const location = anchor ? resolveTextAnchor(anchor) : null;
    showSuggestionPreview(
      location?.start ?? button.dataset.start,
      location?.end ?? button.dataset.end,
      button.dataset.preview === "replacement" ? button.dataset.replacement || "" : null
    );
  }

  feedbackEl.addEventListener("pointerover", (e) => {
    const button = e.target.closest("[data-preview]");
    if (!button || !feedbackEl.contains(button) || chatBusy) return;
    previewChatAnchor(button);
  });

  feedbackEl.addEventListener("pointerout", (e) => {
    const button = e.target.closest("[data-preview]");
    if (!button || !feedbackEl.contains(button) || button.contains(e.relatedTarget)) return;
    clearSuggestionPreview();
  });

  const EDITING_INPUT_TYPES = new Set([
    "insertText",
    "insertCompositionText",
    "insertLineBreak",
    "insertReplacementText",
  ]);

  function chatMessageAt(node) {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    return element?.closest(".chat-msg") || null;
  }

  function selectedChatMessage() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !feedbackEl.contains(selection.anchorNode)) return null;
    const message = chatMessageAt(selection.anchorNode);
    return message && message.contains(selection.focusNode) ? message : null;
  }

  function editableChatMessage() {
    const message = selectedChatMessage();
    return message?.classList.contains("user") && !chatBusy ? message : null;
  }

  function chatMessageText(message) {
    return message.querySelector(".chat-msg-body").innerText.trim();
  }

  function beginChatEdit(message) {
    if (editingChatMessage) return;
    editingChatMessage = { msgIndex: Number(message.dataset.msgIndex) };
    message.classList.add("is-editing");
    feedbackEl.closest("#feedback-pane")?.classList.add("is-editing-message");
  }

  function clearChatEdit() {
    editingChatMessage = null;
    feedbackEl.closest("#feedback-pane")?.classList.remove("is-editing-message");
  }

  function cancelChatEdit() {
    clearChatEdit();
    renderChatThread();
  }

  function toggleThinking(msgIndex) {
    const msg = activeChat()?.messages?.[msgIndex];
    if (!msg) return;
    msg.thinkingCollapsed = msg.thinkingCollapsed === false;
    renderChatThread();
    const label = feedbackEl.querySelector(`.chat-msg[data-msg-index="${msgIndex}"] .chat-thinking-label > span:last-child`);
    if (label) {
      feedbackEl.querySelector(".chat-thread").focus();
      const range = document.createRange();
      range.setStart(label.firstChild, 0);
      range.collapse(true);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    if (!chatBusy) void persistChatsNow();
  }

  function selectedThinking() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !feedbackEl.contains(selection.anchorNode)) return null;
    const element = selection.anchorNode.nodeType === 1 ? selection.anchorNode : selection.anchorNode.parentElement;
    return element?.closest(".chat-thinking") || null;
  }

  function selectedChip() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !feedbackEl.contains(selection.anchorNode)) return null;
    const element = selection.anchorNode.nodeType === 1 ? selection.anchorNode : selection.anchorNode.parentElement;
    const chip = element?.closest(".chat-mention, .chat-suggestion");
    return chip?.querySelector("[data-chat-action]") ? chip : null;
  }

  let previewedChip = null;

  function syncCaretHighlights() {
    const chip = selectedChip();
    const current = [selectedThinking(), chip];
    feedbackEl.querySelectorAll(".has-caret").forEach((el) => {
      if (!current.includes(el)) el.classList.remove("has-caret");
    });
    current.forEach((el) => el?.classList.add("has-caret"));
    if (chip === previewedChip) return;
    previewedChip = chip;
    if (!chip) {
      clearSuggestionPreview();
    } else if (!chatBusy) {
      previewChatAnchor(chip.querySelector('[data-preview="replacement"]') || chip.querySelector("[data-preview]"));
    }
  }

  function caretAtThreadEnd() {
    const selection = window.getSelection();
    const thread = feedbackEl.querySelector(".chat-thread");
    if (!thread || !selection?.rangeCount || !selection.isCollapsed) return false;
    if (!thread.contains(selection.anchorNode)) return false;
    const rest = document.createRange();
    rest.selectNodeContents(thread);
    rest.setStart(selection.anchorNode, selection.anchorOffset);
    return rest.toString().trim() === "";
  }

  function focusThreadEnd() {
    const thread = feedbackEl.querySelector(".chat-thread");
    const lastBody = thread?.lastElementChild?.querySelector(".chat-msg-body");
    if (!lastBody) return false;
    thread.focus();
    const walker = document.createTreeWalker(lastBody, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.textContent.trim() && !node.parentElement.closest("[contenteditable='false']")
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT,
    });
    let lastText = null;
    while (walker.nextNode()) lastText = walker.currentNode;
    const range = document.createRange();
    if (lastText) {
      range.setStart(lastText, lastText.textContent.length);
      range.collapse(true);
    } else {
      range.selectNodeContents(lastBody);
      range.collapse(false);
    }
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  feedbackEl.addEventListener("beforeinput", (e) => {
    if (!e.target.closest(".chat-thread") || e.target.closest(".chat-comment-note")) return;
    const message = editableChatMessage();
    const isEdit =
      EDITING_INPUT_TYPES.has(e.inputType) ||
      (e.inputType.startsWith("delete") && e.inputType !== "deleteByDrag");
    if (!message || !isEdit) {
      e.preventDefault();
      if (e.inputType === "insertText" && e.data) startChatComment(e.data);
      return;
    }
    beginChatEdit(message);
  });

  feedbackEl.addEventListener("input", (e) => {
    const note = e.target.closest(".chat-comment-note");
    if (!note) return;
    const id = note.closest("[data-comment-id]").dataset.commentId;
    forEachChatComment(activeChat(), (c) => {
      if (c.id === id) c.note = note.textContent;
    });
  });

  feedbackEl.addEventListener("focusout", (e) => {
    const note = e.target.closest(".chat-comment-note");
    if (!note?.isConnected) return;
    if (!note.textContent.trim()) {
      removeChatComment(note.closest("[data-comment-id]").dataset.commentId);
      renderChatThread();
      syncChatComposer();
    }
    void persistChatsNow();
  });

  feedbackEl.addEventListener("paste", (e) => {
    if (!e.target.closest(".chat-thread") || e.target.closest(".chat-comment-note")) return;
    e.preventDefault();
    if (!editableChatMessage()) return;
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
  });

  feedbackEl.addEventListener("drop", (e) => {
    if (e.target.closest(".chat-thread")) e.preventDefault();
  });

  feedbackEl.addEventListener("keydown", (e) => {
    if (!e.target.closest(".chat-thread") || e.target.closest("button")) return;
    const commentNote = selectedCommentNote();
    if (commentNote) {
      if (e.key === "Escape") {
        e.preventDefault();
        cancelChatComment(commentNote.closest("[data-comment-id]").dataset.commentId);
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        chatInput.focus();
        syncChatComposer();
      } else if (!e.shiftKey && !e.isComposing) {
        const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
        const backward = e.key === "ArrowUp" || e.key === "ArrowLeft";
        if ((forward || backward) && caretAtNoteEdge(commentNote, forward)) {
          e.preventDefault();
          moveCaretOutOfComment(commentNote, forward);
        }
      }
      return;
    }
    const thinking = e.key === "Tab" ? selectedThinking() : null;
    const chip = e.key === "Enter" && !e.shiftKey ? selectedChip() : null;
    if (thinking) {
      e.preventDefault();
      toggleThinking(Number(chatMessageAt(thinking).dataset.msgIndex));
    } else if (chip) {
      e.preventDefault();
      chip.querySelector('[data-chat-action="suggest"], [data-chat-action="mention"]').click();
    } else if (e.key === "Escape" && editingChatMessage) {
      e.preventDefault();
      cancelChatEdit();
    } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const message = editableChatMessage();
      const text = message && chatMessageText(message);
      if (text) void sendChat({ retryUserIndex: Number(message.dataset.msgIndex), overrideText: text });
    } else if (e.key === "ArrowDown" && !e.shiftKey && caretAtThreadEnd() && !chatInput.disabled) {
      e.preventDefault();
      chatInput.focus();
    }
  });

  document.addEventListener("selectionchange", () => {
    syncCaretHighlights();
    discardEmptyChatComments();
    if (!editingChatMessage) return;
    const message = selectedChatMessage();
    if (Number(message?.dataset.msgIndex) !== editingChatMessage.msgIndex) cancelChatEdit();
  });

  chatInput.addEventListener("input", () => {
    composerDraft = chatInput.value || "";
    resizeTextarea(chatInput);
    syncChatComposer();
  });

  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendChat();
    } else if (e.key === "ArrowUp" && chatInput.selectionStart === 0 && chatInput.selectionEnd === 0) {
      if (focusThreadEnd()) e.preventDefault();
    }
  });

  // Resizable divider between draft and feedback
  const splitStorageKey = "kindred-draft-pane-width";
  let resizing = false;

  function setSplitFromClientX(clientX) {
    const rect = panes.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = clientX - rect.left;
    const min = 360;
    const max = rect.width - 300 - 5;
    const clamped = Math.min(max, Math.max(min, x));
    const leftPct = (clamped / rect.width) * 100;
    draftPane.style.setProperty("--draft-pane-width", `${leftPct}%`);
    localStorage.setItem(splitStorageKey, String(leftPct));
  }

  const savedSplit = Number.parseFloat(localStorage.getItem(splitStorageKey));
  if (Number.isFinite(savedSplit)) {
    draftPane.style.setProperty("--draft-pane-width", `${savedSplit}%`);
  }

  function endResize() {
    if (!resizing) return;
    resizing = false;
    divider.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }

  divider.addEventListener("pointerdown", (e) => {
    if (compactLayout.matches) return;
    if (e.button !== 0) return;
    e.preventDefault();
    resizing = true;
    divider.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    divider.setPointerCapture(e.pointerId);
  });

  divider.addEventListener("pointermove", (e) => {
    if (compactLayout.matches) return;
    if (!resizing) return;
    setSplitFromClientX(e.clientX);
  });

  divider.addEventListener("pointerup", endResize);
  divider.addEventListener("pointercancel", endResize);

  divider.addEventListener("keydown", (e) => {
    if (compactLayout.matches) return;
    const step = e.shiftKey ? 40 : 16;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const rect = panes.getBoundingClientRect();
      const current = draftPane.getBoundingClientRect().width;
      const next = current + (e.key === "ArrowLeft" ? -step : step);
      setSplitFromClientX(rect.left + next);
    }
  });

  window.addEventListener("beforeunload", () => {
    if (saveTimer != null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    // Fire-and-forget; browsers may truncate async work on unload.
    persistActiveDraftNow();
  });

  window.addEventListener("popstate", () => {
    void queueBrowserRouteNavigation(applyBrowserRoute);
  });

  let composerSepObserver;
  composerSepObserver = new ResizeObserver(() => {
    syncComposerSeparators();
  });
  composerSepObserver.observe(feedbackEl);
  composerSepObserver.observe(chatComposer);
  window.addEventListener("resize", () => syncComposerSeparators());

  document.addEventListener(
    "keydown",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (e.altKey || e.shiftKey) return;
  
      const key = e.key.toLowerCase();

      if (key === ";") {
        e.preventDefault();
        e.stopPropagation();
        if (compactLayout.matches) setWorkspace("draft");
        focusEditorSoon({ allowHome: true });
      }
      else if (key === "[") {
        e.preventDefault();
        e.stopPropagation();
        if (activeDraftId) setPaneMode("chat");
        else stepDraftFolderFilter(-1);
      }
      else if (key === "]") {
        e.preventDefault();
        e.stopPropagation();
        if (activeDraftId) setPaneMode("git");
        else stepDraftFolderFilter(1);
      }
      else if (key === "enter") {
        if (paneMode === "git" && activeDraftId && !gitBusy && !isViewingHistory() && hasExportableBody()) {
          e.preventDefault();
          e.stopPropagation();
          void runGit(manualCommit);
        }
        if (paneMode === "chat" && canUseComposer()) {
          e.preventDefault();
          e.stopPropagation();
          void sendChat();
        }
      }
      else if (key === "/") {
        e.preventDefault();
        e.stopPropagation();
        void focusOrStartChat();
      }
      else if (activeDraftId && (key === "8" || key === "9" || key === "0")) {
        e.preventDefault();
        e.stopPropagation();
        if (key === "8") void runGit(() => setDirtyEditView("Text"));
        else if (key === "9") void runGit(() => setDirtyEditView("Diff"));
        else void runGit(enterDirtyReview);
      }
    },
    true
  );

  (async () => {
    try {
      setStatus("loading drafts...");
      await storeReady;
      await refreshDraftList();
      await applyBrowserRoute();
      startGoogleDocsPolling();
      document.addEventListener("visibilitychange", () => {
        googleDocsPoller.cancel();
        if (document.hidden) googleDocsPoller.schedule();
        else void googleDocsPoller.trigger();
      });
      updateMeta();
      void refreshActiveModel();
      window.addEventListener("focus", () => void refreshActiveModel());
      setStatus("");
      warmPopularFontsAfterIdle();
      warmPandocAfterStartup();
    } catch (err) {
      console.error(err);
      setStatus(String(err.message || err), "danger");
    }
  })();
  window.addEventListener("beforeunload", () => {
    googleDocsPoller.stop();
  }, { once: true });
})();

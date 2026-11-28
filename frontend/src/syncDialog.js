import { debugEvent } from "./debug.js";
import { googleDocumentIdFromUrl } from "./gdocsSync.js";
import { escapeHtml } from "./htmlEscape.js";
import { describeLinkBox, dialogChoice, googleDocumentUrl } from "./syncDialogModel.js";

const SESSION_URL = "/api/google-docs/session";
const OAUTH_START_URL = "/api/google-docs/oauth/start";
const OAUTH_CHANNEL = "kindred-google-docs";
const POPUP_NAME = "google-docs-oauth";
const POPUP_FEATURES = "popup,width=560,height=720";
const TITLE_LOOKUP_DEBOUNCE_MS = 300;
const POPUP_POLL_MS = 1000;

async function fetchConnected() {
  const response = await fetch(SESSION_URL);
  if (!response.ok) throw new Error(`Google session check failed (${response.status})`);
  return (await response.json()).connected === true;
}

async function fetchDocumentTitle(documentId, signal) {
  const response = await fetch(`/api/google-docs/title?documentId=${encodeURIComponent(documentId)}`, { signal });
  if (!response.ok) return null;
  return (await response.json()).title || "Untitled";
}

function dialogHtml(content) {
  return `<div class="sync-dialog-body"><h2 class="sync-dialog-title">Sync</h2>${content}</div>`;
}

/**
 * Opens the sync dialog and resolves with { kind: "link", link }, { kind: "new" }, { kind: "stop" },
 * or null when the user cancels or only confirms the doc that is already synced.
 */
export function openSyncDialog({ linkedDocumentId = null } = {}) {
  const dialog = document.getElementById("sync-dialog");
  const listeners = new AbortController();
  let settled = false;
  let channel = null;
  let popup = null;
  let popupPollTimer = null;
  let popupCloseChecked = false;
  let lookup = null;
  let lookupTimer = null;
  let lookupAbort = null;
  let view = "loading";
  let input = null;

  debugEvent("gdocsSync", "sync-dialog-opened", {
    linkedDocumentId,
    oauthStartUrl: OAUTH_START_URL,
    popupPollMs: POPUP_POLL_MS,
    titleLookupDebounceMs: TITLE_LOOKUP_DEBOUNCE_MS,
  });

  return new Promise((resolve, reject) => {
    function cleanup() {
      clearInterval(popupPollTimer);
      clearTimeout(lookupTimer);
      lookupAbort?.abort();
      channel?.close();
      popup?.close();
      listeners.abort();
      if (dialog.open) dialog.close();
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      debugEvent("gdocsSync", "sync-dialog-closed", { result: result?.kind ?? null, view });
      resolve(result);
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      console.error("[gdocsSync] sync dialog failed", error);
      reject(error);
    }

    function openPopup() {
      popup = window.open(OAUTH_START_URL, POPUP_NAME, POPUP_FEATURES);
      popupCloseChecked = false;
      debugEvent("gdocsSync", "sync-dialog-popup", { blocked: !popup });
    }

    async function checkPopupClosed() {
      if (!popup?.closed || popupCloseChecked) return;
      popupCloseChecked = true;
      const connected = await fetchConnected().catch(() => false);
      if (!settled && connected) showConnected("popup-closed");
    }

    function showWaiting() {
      view = "waiting";
      dialog.innerHTML = dialogHtml(`
        <p class="sync-dialog-text">Please approve Google Account access in order to sync to Google Docs</p>
        <div class="sync-dialog-foot">
          <button type="button" class="btn btn-tertiary" data-action="cancel">Cancel</button>
          <button type="button" class="btn btn-secondary" data-action="reopen">Reopen window</button>
        </div>`);
      channel = new BroadcastChannel(OAUTH_CHANNEL);
      channel.onmessage = (event) => {
        if (event.data?.type === "connected") showConnected("broadcast");
      };
      popupPollTimer = setInterval(checkPopupClosed, POPUP_POLL_MS);
      openPopup();
    }

    function showConnected(source) {
      if (view === "pick") return;
      debugEvent("gdocsSync", "sync-dialog-connected", { source });
      clearInterval(popupPollTimer);
      channel?.close();
      channel = null;
      popup?.close();
      popup = null;
      view = "pick";
      dialog.innerHTML = dialogHtml(`
        <p class="sync-dialog-doc"></p>
        <input class="sync-dialog-input" type="text" placeholder="Paste a Google Docs link" autocomplete="off"
          spellcheck="false" aria-label="Google Docs link"
          value="${escapeHtml(linkedDocumentId ? googleDocumentUrl(linkedDocumentId) : "")}">
        <div class="sync-dialog-foot">
          ${linkedDocumentId ? '<button type="button" class="btn btn-tertiary sync-dialog-stop" data-action="stop">Stop syncing</button>' : ""}
          <button type="button" class="btn btn-tertiary" data-action="cancel">Cancel</button>
          <button type="button" class="btn btn-primary" data-action="primary"></button>
        </div>`);
      input = dialog.querySelector(".sync-dialog-input");
      input.addEventListener("input", () => scheduleLookup(), { signal: listeners.signal });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") submit();
      }, { signal: listeners.signal });
      input.focus();
      scheduleLookup(0);
    }

    function currentBox() {
      return describeLinkBox({ value: input.value, linkedDocumentId, lookup });
    }

    function refreshPick() {
      if (view !== "pick") return currentBox();
      const box = currentBox();
      const slot = dialog.querySelector(".sync-dialog-doc");
      slot.innerHTML = box.name.href
        ? `<a href="${escapeHtml(box.name.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(box.name.text)}</a>`
        : escapeHtml(box.name.text);
      const primary = dialog.querySelector('[data-action="primary"]');
      primary.textContent = box.primary.label;
      primary.disabled = box.primary.disabled;
      return box;
    }

    function scheduleLookup(delayMs = TITLE_LOOKUP_DEBOUNCE_MS) {
      const documentId = googleDocumentIdFromUrl(input.value);
      if (!documentId) {
        clearTimeout(lookupTimer);
        lookupAbort?.abort();
        lookup = null;
        refreshPick();
        return;
      }
      if (lookup?.documentId !== documentId) {
        clearTimeout(lookupTimer);
        lookupAbort?.abort();
        lookup = { documentId, status: "pending" };
        lookupTimer = setTimeout(() => runLookup(documentId), delayMs);
      }
      refreshPick();
    }

    async function runLookup(documentId) {
      lookupAbort = new AbortController();
      const { signal } = lookupAbort;
      let title = null;
      try {
        title = await fetchDocumentTitle(documentId, signal);
      } catch (error) {
        if (signal.aborted) return;
        console.warn("[gdocsSync] sync dialog title lookup failed", { documentId, error: String(error.message || error) });
      }
      if (signal.aborted || lookup?.documentId !== documentId) return;
      lookup = title ? { documentId, status: "found", title } : { documentId, status: "missing" };
      debugEvent("gdocsSync", "sync-dialog-lookup", { documentId, status: lookup.status });
      refreshPick();
    }

    function submit() {
      const box = refreshPick();
      if (box.primary.disabled) return;
      finish(dialogChoice(box, input.value));
    }

    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) return finish(null);
      const action = event.target.closest("[data-action]")?.dataset.action;
      if (action === "cancel") finish(null);
      else if (action === "reopen") openPopup();
      else if (action === "stop") finish({ kind: "stop" });
      else if (action === "primary") submit();
    }, { signal: listeners.signal });
    dialog.addEventListener("close", () => finish(null), { signal: listeners.signal });

    dialog.innerHTML = dialogHtml("");
    dialog.showModal();
    fetchConnected().then((connected) => {
      if (settled) return;
      if (connected) showConnected("session");
      else showWaiting();
    }).catch(fail);
  });
}

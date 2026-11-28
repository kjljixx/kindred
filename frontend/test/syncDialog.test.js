import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSyncDialog } from "../src/syncDialog.js";

const DOCUMENT_ID = "abc123";
const LINK = `https://docs.google.com/document/d/${DOCUMENT_ID}/edit`;

let channels;
let popup;
let session;
let titles;

class FakeChannel {
  constructor(name) {
    this.name = name;
    this.closed = false;
    channels.push(this);
  }

  close() {
    this.closed = true;
  }
}

function mockFetch(url) {
  if (url.startsWith("/api/google-docs/session")) {
    return Promise.resolve({ ok: true, json: async () => ({ connected: session.connected }) });
  }
  const documentId = new URL(url, "http://localhost").searchParams.get("documentId");
  const title = titles[documentId];
  return Promise.resolve(title
    ? { ok: true, json: async () => ({ title }) }
    : { ok: false, status: 404, json: async () => ({}) });
}

function installDialog() {
  const dialog = document.createElement("dialog");
  dialog.id = "sync-dialog";
  dialog.showModal = function showModal() { this.open = true; };
  dialog.close = function close() {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  document.body.append(dialog);
  return dialog;
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const click = (dialog, action) => dialog.querySelector(`[data-action="${action}"]`).click();

function typeInto(dialog, value) {
  const input = dialog.querySelector(".sync-dialog-input");
  input.value = value;
  input.dispatchEvent(new Event("input"));
}

describe("openSyncDialog", () => {
  let dialog;

  beforeEach(() => {
    vi.useFakeTimers();
    channels = [];
    popup = { closed: false, close: vi.fn() };
    session = { connected: true };
    titles = { [DOCUMENT_ID]: "Q3 review" };
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    vi.stubGlobal("fetch", vi.fn(mockFetch));
    vi.spyOn(window, "open").mockImplementation(() => popup);
    dialog = installDialog();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    dialog.remove();
  });

  it("creates a new doc when connected and the box stays empty", async () => {
    const result = openSyncDialog();
    await flush();

    expect(dialog.open).toBe(true);
    expect(dialog.querySelector(".sync-dialog-doc").textContent).toBe("A new Google Doc will be created");
    expect(dialog.querySelector('[data-action="primary"]').textContent).toBe("Create new doc");
    click(dialog, "primary");

    expect(await result).toEqual({ kind: "new" });
    expect(dialog.open).toBe(false);
  });

  it("names a pasted doc after the title lookup, then syncs it", async () => {
    const result = openSyncDialog();
    await flush();

    typeInto(dialog, LINK);
    expect(dialog.querySelector('[data-action="primary"]').disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(300);

    const name = dialog.querySelector(".sync-dialog-doc a");
    expect(name.textContent).toBe("Q3 review");
    expect(name.getAttribute("href")).toBe(LINK);
    click(dialog, "primary");

    expect(await result).toEqual({ kind: "link", link: LINK });
  });

  it("keeps sync disabled when the pasted doc cannot be found", async () => {
    const result = openSyncDialog();
    await flush();

    typeInto(dialog, "https://docs.google.com/document/d/missing/edit");
    await vi.advanceTimersByTimeAsync(300);

    expect(dialog.querySelector(".sync-dialog-doc").textContent).toBe("Couldn't find that doc");
    expect(dialog.querySelector('[data-action="primary"]').disabled).toBe(true);
    click(dialog, "cancel");
    expect(await result).toBeNull();
  });

  it("shows the synced doc with Stop syncing, and Done keeps it", async () => {
    const result = openSyncDialog({ linkedDocumentId: DOCUMENT_ID });
    await flush();

    expect(dialog.querySelector(".sync-dialog-input").value).toBe(LINK);
    expect(dialog.querySelector(".sync-dialog-doc a").textContent).toBe("Q3 review");
    expect(dialog.querySelector('[data-action="primary"]').textContent).toBe("Done");
    expect(dialog.querySelector('[data-action="stop"]')).not.toBeNull();
    click(dialog, "primary");

    expect(await result).toBeNull();
  });

  it("stops syncing", async () => {
    const result = openSyncDialog({ linkedDocumentId: DOCUMENT_ID });
    await flush();
    click(dialog, "stop");
    expect(await result).toEqual({ kind: "stop" });
  });

  it("waits for Google when not connected, and flips to the link box once connected", async () => {
    session.connected = false;
    const result = openSyncDialog();
    await flush();

    expect(dialog.textContent).toContain("Please approve Google Account access in order to sync to Google Docs");
    expect(window.open).toHaveBeenCalledWith("/api/google-docs/oauth/start", "google-docs-oauth", "popup,width=560,height=720");
    expect(dialog.querySelector(".sync-dialog-input")).toBeNull();

    channels[0].onmessage({ data: { type: "connected" } });
    expect(dialog.querySelector(".sync-dialog-input")).not.toBeNull();
    expect(popup.close).toHaveBeenCalled();

    click(dialog, "primary");
    expect(await result).toEqual({ kind: "new" });
  });

  it("flips to the link box when the popup closes after connecting", async () => {
    session.connected = false;
    const result = openSyncDialog();
    await flush();

    session.connected = true;
    popup.closed = true;
    await vi.advanceTimersByTimeAsync(1000);

    expect(dialog.querySelector(".sync-dialog-input")).not.toBeNull();
    click(dialog, "cancel");
    expect(await result).toBeNull();
  });

  it("reopens the sign-in window on request", async () => {
    session.connected = false;
    const result = openSyncDialog();
    await flush();

    click(dialog, "reopen");
    expect(window.open).toHaveBeenCalledTimes(2);
    click(dialog, "cancel");
    expect(await result).toBeNull();
  });

  it("cancelling while waiting closes the sign-in window and the channel", async () => {
    session.connected = false;
    const result = openSyncDialog();
    await flush();

    click(dialog, "cancel");

    expect(await result).toBeNull();
    expect(popup.close).toHaveBeenCalled();
    expect(channels[0].closed).toBe(true);
    expect(dialog.open).toBe(false);
  });

  it("resolves null when the dialog is dismissed with Escape", async () => {
    const result = openSyncDialog();
    await flush();

    dialog.close();

    expect(await result).toBeNull();
  });

  it("rejects when the session check fails", async () => {
    fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    const result = openSyncDialog();
    const settled = expect(result).rejects.toThrow("Google session check failed (500)");
    await flush();
    await settled;
    expect(dialog.open).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGoogleDocsPoller,
  createGoogleDocsPushQueue,
  isRejectedPushError,
} from "../src/gdocsSyncQueue.js";
import {
  googleDocsRevisionFromBatchUpdate,
  planGoogleDocsBatchUpdatePhases,
  transactionsToGoogleDocsPushPlan,
} from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";

const CONFIG = {
  maxRejectedPushAttempts: 3,
  readbackAttempts: 3,
  readbackRetryDelayMs: 500,
  detectRemoteEditsDuringPush: true,
};

const insert = (text) => ({ insertText: { location: { index: 1 }, text } });
const table = { insertTable: { location: { index: 1 }, rows: 1, columns: 1 } };

function entry(id) {
  return { detail: { transactionId: id } };
}

function planFrom(requestGroups) {
  return {
    ...planGoogleDocsBatchUpdatePhases(requestGroups),
    requestCounts: requestGroups.map((requests) => requests.length),
  };
}

function httpError(status, message = `http ${status}`) {
  return Object.assign(new Error(message), { status });
}

function createHarness({ groups = [[insert("a")]], post, read, config = {} } = {}) {
  const reports = [];
  const applied = [];
  const postBatchUpdate = vi.fn(post ?? (async () => ({ writeControl: { requiredRevisionId: "pushed-1" } })));
  const readDocument = vi.fn(read ?? (async () => ({ document: { body: {} }, revisionId: "pushed-1" })));
  const wait = vi.fn(async () => {});
  const buildPlan = vi.fn((batch) => planFrom(batch.map((_, index) => groups[index] ?? [insert(`t${index}`)])));
  const queue = createGoogleDocsPushQueue({
    config: { ...CONFIG, ...config },
    buildPlan,
    postBatchUpdate,
    readDocument,
    wait,
    report: (event, detail) => reports.push({ event, ...detail }),
  });
  groups.forEach((_, index) => queue.push(entry(index + 1)));
  const drain = (options = {}) => queue.drain(
    { documentId: "doc", revisionId: "rev-0" },
    { onApplied: (progress) => applied.push(progress), ...options },
  );
  return { queue, drain, reports, applied, postBatchUpdate, readDocument, wait, buildPlan };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("failed readback after a successful batchUpdate (X1)", () => {
  it("settles the transaction and never re-sends the batch when every readback fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { queue, drain, postBatchUpdate, readDocument, reports, applied } = createHarness({
      read: async () => { throw httpError(429, "Quota exceeded"); },
    });

    const result = await drain();

    expect(result.status).toBe("settled");
    expect(postBatchUpdate).toHaveBeenCalledTimes(1);
    expect(readDocument).toHaveBeenCalledTimes(CONFIG.readbackAttempts);
    expect(queue.size).toBe(0);
    expect(result.revisionId).toBe("pushed-1");
    expect(result.readback).toBeNull();
    expect(applied.flatMap(({ entries }) => entries)).toHaveLength(1);
    expect(reports.filter(({ event }) => event === "readback-failed")).toHaveLength(CONFIG.readbackAttempts);
    expect(reports.find(({ event }) => event === "push-summary")).toMatchObject({ readbackFailures: 3, requests: 1 });
  });

  it("retries only the readback, after a delay", async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(httpError(429, "Quota exceeded"))
      .mockResolvedValueOnce({ document: { body: {} }, revisionId: "pushed-1" });
    const { drain, postBatchUpdate, wait } = createHarness({ read });

    const result = await drain();

    expect(postBatchUpdate).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(CONFIG.readbackRetryDelayMs);
    expect(result.readback).toMatchObject({ revisionId: "pushed-1" });
  });

  it("keeps the previous revision when neither the response nor the readback has one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { drain, reports } = createHarness({
      post: async () => ({}),
      read: async () => { throw new Error("offline"); },
    });

    const result = await drain();

    expect(result.revisionId).toBe("rev-0");
    expect(reports.some(({ event }) => event === "push-revision-unknown")).toBe(true);
  });

  it("does not take the echoed targetRevisionId as the new revision", () => {
    expect(googleDocsRevisionFromBatchUpdate({ writeControl: { targetRevisionId: "old" } })).toBeNull();
    expect(googleDocsRevisionFromBatchUpdate({ writeControl: { requiredRevisionId: "new" } })).toBe("new");
  });
});

describe("multi-phase pushes resume at the failed phase", () => {
  const groups = [[insert("a")], [table, insert("cell")], [insert("tail")]];

  it("splits requests into phases and records which transactions each phase completes", () => {
    const plan = planGoogleDocsBatchUpdatePhases([[insert("a")], [table, insert("cell")], [insert("tail")], []]);
    expect(plan.phases.map(({ requests }) => requests.length)).toEqual([2, 2]);
    expect(plan.phases.map(({ completesThrough }) => completesThrough)).toEqual([1, 4]);
    expect(plan.initiallyComplete).toBe(0);
    expect(planGoogleDocsBatchUpdatePhases([[], [insert("a")]]).initiallyComplete).toBe(1);
  });

  it("does not replay a completed structural phase when a later phase is rejected", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ writeControl: { requiredRevisionId: "pushed-1" } })
      .mockRejectedValueOnce(httpError(400, "bad cell request"))
      .mockResolvedValue({ writeControl: { requiredRevisionId: "pushed-2" } });
    const { queue, drain, applied } = createHarness({ groups, post });

    await expect(drain()).rejects.toThrow("bad cell request");
    expect(post).toHaveBeenCalledTimes(2);
    expect(queue.size).toBe(2);
    expect(applied.flatMap(({ entries }) => entries.map((item) => item.detail.transactionId))).toEqual([1]);

    const result = await drain();

    expect(result.status).toBe("settled");
    expect(post).toHaveBeenCalledTimes(3);
    const [structuralPhase, failedPhase, retriedPhase] = post.mock.calls.map(([argument]) => argument);
    expect(structuralPhase.requests.map((request) => Object.keys(request)[0])).toEqual(["insertText", "insertTable"]);
    expect(retriedPhase.requests).toEqual(failedPhase.requests);
    expect(retriedPhase.targetRevisionId).toBe("pushed-1");
    expect(queue.size).toBe(0);
  });

  it("reports the transactions applied by earlier phases and leaves later ones queued after a failure", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ writeControl: { requiredRevisionId: "pushed-1" } })
      .mockRejectedValueOnce(httpError(500, "backend error"));
    const { queue, drain, applied, buildPlan } = createHarness({ groups, post });

    await expect(drain()).rejects.toThrow("backend error");
    expect(queue.size).toBe(2);
    expect(applied.at(-1).revisionId).toBe("pushed-1");
    expect(buildPlan).toHaveBeenCalledTimes(1);
  });

  it("keeps resuming the same plan when new transactions are queued during retries", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ writeControl: { requiredRevisionId: "pushed-1" } })
      .mockRejectedValueOnce(httpError(503, "unavailable"))
      .mockResolvedValue({ writeControl: { requiredRevisionId: "pushed-2" } });
    const { queue, drain, buildPlan } = createHarness({ groups, post });

    await expect(drain()).rejects.toThrow("unavailable");
    queue.push(entry(99));
    const result = await drain();

    expect(buildPlan).toHaveBeenCalledTimes(1);
    expect(result.entries).toHaveLength(3);
    expect(queue.size).toBe(1);
    expect(post).toHaveBeenCalledTimes(3);
  });
});

describe("a rejected push cannot block the queue (S5)", () => {
  it("classifies which errors count as rejections", () => {
    expect(isRejectedPushError(httpError(400))).toBe(true);
    expect(isRejectedPushError(httpError(404))).toBe(true);
    expect(isRejectedPushError(httpError(401))).toBe(false);
    expect(isRejectedPushError(httpError(403))).toBe(false);
    expect(isRejectedPushError(httpError(408))).toBe(false);
    expect(isRejectedPushError(httpError(429))).toBe(false);
    expect(isRejectedPushError(httpError(500))).toBe(false);
    expect(isRejectedPushError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isRejectedPushError(Object.assign(new Error("translator"), { permanent: true }))).toBe(true);
  });

  it("drops the failing transaction and every later one after the maximum rejections", async () => {
    const { queue, drain, reports } = createHarness({
      groups: [[insert("a")], [insert("b")]],
      post: async () => { throw httpError(400, "Invalid requests[0]"); },
    });
    queue.push(entry(3));

    await expect(drain()).rejects.toThrow("Invalid requests");
    await expect(drain()).rejects.toThrow("Invalid requests");
    const result = await drain();

    expect(result.status).toBe("dropped");
    expect(result.dropped.map(({ detail }) => detail.transactionId)).toEqual([1, 2, 3]);
    expect(result.error.message).toBe("Invalid requests[0]");
    expect(queue.size).toBe(0);
    expect(reports.filter(({ event }) => event === "push-rejected").map(({ attempt }) => attempt)).toEqual([1, 2]);
    expect(reports.find(({ event }) => event === "push-dropped")).toMatchObject({ droppedTransactions: 3, maxAttempts: 3 });
  });

  it("pushes new transactions normally after a drop", async () => {
    let reject = true;
    const post = vi.fn(async () => {
      if (reject) throw httpError(400, "rejected");
      return { writeControl: { requiredRevisionId: "pushed-1" } };
    });
    const { queue, drain } = createHarness({ post });

    await expect(drain()).rejects.toThrow();
    await expect(drain()).rejects.toThrow();
    expect((await drain()).status).toBe("dropped");

    reject = false;
    queue.push(entry(10));
    const result = await drain();

    expect(result.status).toBe("settled");
    expect(queue.size).toBe(0);
  });

  it("counts a rejected push again from zero after a successful one", async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(httpError(400, "rejected"))
      .mockRejectedValueOnce(httpError(400, "rejected"))
      .mockResolvedValue({ writeControl: { requiredRevisionId: "pushed-1" } });
    const { queue, drain } = createHarness({ post });

    await expect(drain()).rejects.toThrow();
    await expect(drain()).rejects.toThrow();
    expect((await drain()).status).toBe("settled");

    post.mockRejectedValue(httpError(400, "rejected"));
    queue.push(entry(5));
    await expect(drain()).rejects.toThrow();
    await expect(drain()).rejects.toThrow();
    expect((await drain()).status).toBe("dropped");
  });

  it("keeps retrying network errors, 5xx, 429 and auth failures without dropping", async () => {
    const failures = [new TypeError("Failed to fetch"), httpError(500), httpError(503), httpError(429), httpError(401), httpError(403)];
    const post = vi.fn(async () => {
      const failure = failures.shift();
      if (failure) throw failure;
      return { writeControl: { requiredRevisionId: "pushed-1" } };
    });
    const { queue, drain } = createHarness({ post });

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(drain()).rejects.toThrow();
      expect(queue.size).toBe(1);
    }
    expect((await drain()).status).toBe("settled");
  });

  it("drops a transaction the translator cannot convert", async () => {
    const reports = [];
    const queue = createGoogleDocsPushQueue({
      config: CONFIG,
      buildPlan: () => { throw new Error("cannot translate"); },
      postBatchUpdate: vi.fn(),
      readDocument: vi.fn(),
      report: (event, detail) => reports.push({ event, ...detail }),
    });
    queue.push(entry(1));
    queue.push(entry(2));
    const drain = () => queue.drain({ documentId: "doc", revisionId: "rev-0" });

    await expect(drain()).rejects.toThrow("cannot translate");
    await expect(drain()).rejects.toThrow("cannot translate");
    const result = await drain();

    expect(result.status).toBe("dropped");
    expect(result.dropped).toHaveLength(2);
    expect(queue.size).toBe(0);
  });

  it("ignores the result of a drain whose queue was cleared meanwhile", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { queue, drain, applied } = createHarness({
      post: async () => { await gate; return { writeControl: { requiredRevisionId: "pushed-1" } }; },
    });

    const pending = drain();
    queue.clear();
    queue.push(entry(50));
    release();

    expect((await pending).status).toBe("stale");
    expect(queue.size).toBe(1);
    expect(applied).toEqual([]);
  });
});

describe("remote edits between push and readback (S1)", () => {
  it("records the revision the push produced and flags a differing readback revision", async () => {
    const { drain, reports } = createHarness({
      read: async () => ({ document: {}, revisionId: "remote-edit-2" }),
    });

    const result = await drain();

    expect(result.remoteChangeDuringPush).toBe(true);
    expect(result.revisionId).toBe("pushed-1");
    expect(reports.find(({ event }) => event === "remote-change-during-push")).toMatchObject({
      responseRevisionId: "pushed-1",
      readbackRevisionId: "remote-edit-2",
    });
  });

  it("records the shared revision when nothing else changed", async () => {
    const { drain } = createHarness();
    const result = await drain();
    expect(result.remoteChangeDuringPush).toBe(false);
    expect(result.revisionId).toBe("pushed-1");
  });

  it("keeps the older revision when a later phase would otherwise hide an earlier remote edit", async () => {
    const responses = ["pushed-1", "pushed-2"];
    const readbacks = ["remote-after-1", "pushed-2"];
    const { drain } = createHarness({
      groups: [[table], [insert("b")]],
      post: async () => ({ writeControl: { requiredRevisionId: responses.shift() } }),
      read: async () => ({ document: {}, revisionId: readbacks.shift() }),
    });

    const result = await drain();

    expect(result.remoteChangeDuringPush).toBe(true);
    expect(result.revisionId).toBe("pushed-1");
  });

  it("uses the push response, not the readback, as the base of the next phase", async () => {
    const { drain, postBatchUpdate } = createHarness({
      groups: [[table], [insert("b")]],
      post: async ({ requests }) => ({ writeControl: { requiredRevisionId: requests[0].insertTable ? "pushed-1" : "pushed-2" } }),
      read: async () => ({ document: {}, revisionId: "includes-remote-edit" }),
    });

    await drain();

    expect(postBatchUpdate.mock.calls[1][0].targetRevisionId).toBe("pushed-1");
  });

  it("falls back to the readback revision when detection is disabled", async () => {
    const { drain } = createHarness({
      config: { detectRemoteEditsDuringPush: false },
      read: async () => ({ document: {}, revisionId: "readback-rev" }),
    });
    const result = await drain();
    expect(result.remoteChangeDuringPush).toBe(false);
    expect(result.revisionId).toBe("readback-rev");
  });
});

describe("push plan from real editor transactions", () => {
  it("counts the requests of each transaction and completes it in one phase", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const transactions = [];
    const editor = createKindredEditor({
      element,
      content: "<p>base</p>",
      onTransaction: ({ transaction }) => transactions.push({ transaction, before: transaction.before }),
    });
    transactions.length = 0;

    editor.commands.setTextSelection(5);
    editor.commands.insertContent(" x");
    const plan = transactionsToGoogleDocsPushPlan(transactions.filter(({ transaction }) => transaction.docChanged));

    expect(plan.requestCounts).toHaveLength(1);
    expect(plan.requestCounts[0]).toBeGreaterThan(0);
    expect(plan.phases).toHaveLength(1);
    expect(plan.phases[0]).toMatchObject({ completesThrough: 1 });
    expect(plan.initiallyComplete).toBe(0);
    editor.destroy();
    element.remove();
  });
});

describe("replacing queued transactions after a rebase", () => {
  it("rebuilds the plan from the replacement entries and targets the new revision", async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(httpError(503, "unavailable"))
      .mockResolvedValue({ writeControl: { requiredRevisionId: "pushed-2" } });
    const { queue, reports, buildPlan, postBatchUpdate } = createHarness({ post });
    const syncState = { documentId: "doc", revisionId: "rev-0" };
    await expect(queue.drain(syncState)).rejects.toThrow("unavailable");
    expect(queue.hasPartialJob).toBe(false);

    expect(queue.replaceEntries([entry(7), entry(8)])).toBe(true);
    const result = await queue.drain({ ...syncState, revisionId: "rev-pull" });

    expect(result.status).toBe("settled");
    expect(buildPlan).toHaveBeenCalledTimes(2);
    expect(buildPlan.mock.calls[1][0].map(({ detail }) => detail.transactionId)).toEqual([7, 8]);
    expect(postBatchUpdate.mock.calls.at(-1)[0].targetRevisionId).toBe("rev-pull");
    expect(reports.find(({ event }) => event === "entries-replaced")).toMatchObject({ before: 1, after: 2, discardedJob: true });
  });

  it("refuses to replace entries once a phase of the job reached Google", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ writeControl: { requiredRevisionId: "pushed-1" } })
      .mockRejectedValueOnce(httpError(500, "backend error"));
    const { queue, drain, reports } = createHarness({ groups: [[insert("a")], [table, insert("cell")], [insert("tail")]], post });
    await expect(drain()).rejects.toThrow("backend error");
    expect(queue.hasPartialJob).toBe(true);

    expect(queue.replaceEntries([entry(9)])).toBe(false);

    expect(queue.size).toBe(2);
    expect(reports.find(({ event }) => event === "replace-refused")).toMatchObject({ reason: "job-partially-sent" });
  });
});

describe("pushes that generate no requests (V3)", () => {
  it("warns about a transaction without requests and still settles it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { queue, drain, reports, postBatchUpdate } = createHarness({ groups: [[]] });

    const result = await drain();

    expect(result.status).toBe("settled");
    expect(postBatchUpdate).not.toHaveBeenCalled();
    expect(queue.size).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(reports.find(({ event }) => event === "no-requests")).toMatchObject({ transactionId: 1 });
    expect(reports.find(({ event }) => event === "push-summary")).toMatchObject({ emptyTransactions: 1, phases: 0 });
  });

  it("reads the document back for verification when asked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { drain, readDocument } = createHarness({ groups: [[]] });

    const result = await drain({ readbackWhenEmpty: true });

    expect(readDocument).toHaveBeenCalledTimes(1);
    expect(result.readback).toMatchObject({ revisionId: "pushed-1" });
  });

  it("does not read back an empty push by default", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { drain, readDocument } = createHarness({ groups: [[]] });
    await drain();
    expect(readDocument).not.toHaveBeenCalled();
  });

  it("reports only the empty transactions in a mixed batch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { drain, reports } = createHarness({ groups: [[insert("a")], [], [insert("c")]] });
    await drain();
    expect(reports.filter(({ event }) => event === "no-requests").map(({ transactionId }) => transactionId)).toEqual([2]);
  });
});

describe("polling keeps running (P1)", () => {
  function fakeTimers() {
    const pending = new Map();
    let nextId = 1;
    return {
      setTimeout: (callback) => { pending.set(nextId, callback); return nextId++; },
      clearTimeout: (id) => pending.delete(id),
      get count() { return pending.size; },
      async fire() {
        const [[id, callback]] = [...pending.entries()];
        pending.delete(id);
        callback();
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  it("schedules the next tick after a tick that returns early", async () => {
    const timers = fakeTimers();
    const tick = vi.fn(async () => {});
    const poller = createGoogleDocsPoller({ intervalMs: 200, tick, timers });

    poller.start();
    await timers.fire();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(timers.count).toBe(1);
    await timers.fire();
    expect(tick).toHaveBeenCalledTimes(2);
    expect(timers.count).toBe(1);
  });

  it("schedules the next tick after a tick that throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const timers = fakeTimers();
    const poller = createGoogleDocsPoller({ intervalMs: 200, tick: async () => { throw new Error("boom"); }, timers });

    poller.start();
    await timers.fire();

    expect(timers.count).toBe(1);
  });

  it("does not start a second tick while one is running and schedules after it ends", async () => {
    const timers = fakeTimers();
    let finish;
    const tick = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const poller = createGoogleDocsPoller({ intervalMs: 200, tick, timers });
    poller.start();

    const first = poller.trigger();
    await poller.trigger();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(poller.running).toBe(true);
    finish();
    await first;

    expect(poller.running).toBe(false);
    expect(timers.count).toBe(1);
  });

  it("stops scheduling after stop and restarts on a trigger plus start", async () => {
    const timers = fakeTimers();
    const tick = vi.fn(async () => {});
    const poller = createGoogleDocsPoller({ intervalMs: 200, tick, timers });
    poller.start();
    poller.stop();
    expect(timers.count).toBe(0);

    await poller.trigger();
    expect(timers.count).toBe(0);

    poller.start();
    expect(timers.count).toBe(1);
  });

  it("uses a single timer when scheduled repeatedly", () => {
    const timers = fakeTimers();
    const poller = createGoogleDocsPoller({ intervalMs: 200, tick: async () => {}, timers });
    poller.start();
    poller.schedule();
    poller.schedule();
    expect(timers.count).toBe(1);
  });
});

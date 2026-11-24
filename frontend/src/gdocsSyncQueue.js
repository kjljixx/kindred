import { CONFIG } from "./config.js";
import {
  googleDocsRevisionFromBatchUpdate,
  postGoogleDocsBatchUpdate,
  readGoogleDocument,
  transactionsToGoogleDocsPushPlan,
} from "./gdocsSync.js";

const TRANSIENT_CLIENT_ERROR_STATUSES = new Set([401, 403, 408, 429]);

function errorText(error) {
  return String(error?.message || error);
}

/** A 4xx other than auth, timeout and rate limit means Google will keep refusing the same request. */
export function isRejectedPushError(error) {
  if (error?.permanent) return true;
  const status = error?.status;
  return Number.isInteger(status)
    && status >= 400
    && status < 500
    && !TRANSIENT_CLIENT_ERROR_STATUSES.has(status);
}

/**
 * Ordered queue of editor transactions waiting for Google Docs.
 * Once a batchUpdate succeeds its requests are never sent again: progress is kept per phase,
 * a failed readback only costs a retry of the readback, and a failed phase resumes at that phase.
 */
export function createGoogleDocsPushQueue({
  config = CONFIG.googleDocs.sync,
  buildPlan = transactionsToGoogleDocsPushPlan,
  postBatchUpdate = postGoogleDocsBatchUpdate,
  readDocument = readGoogleDocument,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = () => {},
} = {}) {
  const entries = [];
  let job = null;
  let rejectedAttempts = 0;
  let epoch = 0;

  function createJob(syncState) {
    const batch = entries.slice();
    let plan;
    try {
      plan = buildPlan(batch);
    } catch (error) {
      error.permanent = true;
      throw error;
    }
    const emptyEntries = batch.filter((_, index) => plan.requestCounts[index] === 0);
    emptyEntries.forEach((entry) => {
      console.warn("[gdocsSync] transaction produced no Google Docs requests; Google may now differ from the editor", entry.detail);
      report("no-requests", entry.detail ?? {});
    });
    return {
      entries: batch,
      plan,
      nextPhase: 0,
      settledCount: 0,
      targetRevisionId: syncState.revisionId,
      recordedRevisionId: syncState.revisionId,
      readback: null,
      remoteChangeDuringPush: false,
      readbackFailures: 0,
      requestsSent: 0,
      emptyTransactions: emptyEntries.length,
    };
  }

  function applyProgress(activeJob, completeCount, onApplied) {
    const settled = activeJob.entries.slice(activeJob.settledCount, completeCount);
    entries.splice(0, settled.length);
    activeJob.settledCount = completeCount;
    onApplied?.({ entries: settled, revisionId: activeJob.recordedRevisionId });
  }

  async function readbackBestEffort(activeJob, documentId) {
    for (let attempt = 1; attempt <= config.readbackAttempts; attempt += 1) {
      try {
        return await readDocument(documentId);
      } catch (error) {
        activeJob.readbackFailures += 1;
        report("readback-failed", { attempt, attempts: config.readbackAttempts, error: errorText(error) });
        if (attempt < config.readbackAttempts) await wait(config.readbackRetryDelayMs);
      }
    }
    console.warn("[gdocsSync] readback after a successful push failed; continuing with the revision from the push response");
    return null;
  }

  function recordPhaseRevisions(activeJob, responseRevisionId, readback) {
    const readbackRevisionId = readback?.revisionId ?? null;
    activeJob.readback = readback;
    const remoteChanged = Boolean(
      config.detectRemoteEditsDuringPush
      && responseRevisionId
      && readbackRevisionId
      && responseRevisionId !== readbackRevisionId,
    );
    const alreadyFlagged = activeJob.remoteChangeDuringPush;
    if (remoteChanged) {
      activeJob.remoteChangeDuringPush = true;
      report("remote-change-during-push", { responseRevisionId, readbackRevisionId });
    }
    if (!responseRevisionId && !readbackRevisionId) {
      report("push-revision-unknown", { keptRevisionId: activeJob.targetRevisionId });
    }
    if (!alreadyFlagged) {
      activeJob.recordedRevisionId = config.detectRemoteEditsDuringPush
        ? responseRevisionId ?? readbackRevisionId ?? activeJob.recordedRevisionId
        : readbackRevisionId ?? responseRevisionId ?? activeJob.recordedRevisionId;
    }
    activeJob.targetRevisionId = responseRevisionId ?? readbackRevisionId ?? activeJob.targetRevisionId;
  }

  async function runJob(syncState, { onApplied, readbackWhenEmpty = false }, drainEpoch) {
    const activeJob = job;
    const { plan } = activeJob;
    if (plan.initiallyComplete) applyProgress(activeJob, plan.initiallyComplete, onApplied);
    while (activeJob.nextPhase < plan.phases.length) {
      const phase = plan.phases[activeJob.nextPhase];
      const payload = await postBatchUpdate({
        documentId: syncState.documentId,
        targetRevisionId: activeJob.targetRevisionId,
        requests: phase.requests,
      });
      if (drainEpoch !== epoch) return { status: "stale" };
      activeJob.nextPhase += 1;
      activeJob.requestsSent += phase.requests.length;
      const readback = await readbackBestEffort(activeJob, syncState.documentId);
      if (drainEpoch !== epoch) return { status: "stale" };
      recordPhaseRevisions(activeJob, googleDocsRevisionFromBatchUpdate(payload), readback);
      applyProgress(activeJob, phase.completesThrough, onApplied);
    }
    if (!plan.phases.length && readbackWhenEmpty) {
      activeJob.readback = await readbackBestEffort(activeJob, syncState.documentId);
      if (drainEpoch !== epoch) return { status: "stale" };
    }
    applyProgress(activeJob, activeJob.entries.length, onApplied);
    job = null;
    rejectedAttempts = 0;
    report("push-summary", {
      transactions: activeJob.entries.length,
      phases: plan.phases.length,
      requests: activeJob.requestsSent,
      emptyTransactions: activeJob.emptyTransactions,
      readbackFailures: activeJob.readbackFailures,
      remoteChangeDuringPush: activeJob.remoteChangeDuringPush,
      revisionId: activeJob.recordedRevisionId,
    });
    return {
      status: "settled",
      entries: activeJob.entries,
      revisionId: activeJob.recordedRevisionId,
      readback: activeJob.readback,
      remoteChangeDuringPush: activeJob.remoteChangeDuringPush,
    };
  }

  function handleFailure(error) {
    if (!isRejectedPushError(error)) throw error;
    rejectedAttempts += 1;
    const detail = {
      attempt: rejectedAttempts,
      maxAttempts: config.maxRejectedPushAttempts,
      status: error.status ?? null,
      error: errorText(error),
    };
    if (rejectedAttempts < config.maxRejectedPushAttempts) {
      report("push-rejected", detail);
      throw error;
    }
    const dropped = entries.splice(0);
    const phasesApplied = job?.nextPhase ?? 0;
    job = null;
    rejectedAttempts = 0;
    report("push-dropped", { ...detail, droppedTransactions: dropped.length, phasesApplied });
    return { status: "dropped", dropped, error, phasesApplied };
  }

  return {
    get size() {
      return entries.length;
    },
    get hasPartialJob() {
      return Boolean(job) && job.nextPhase > 0;
    },
    entries: () => entries.slice(),
    push: (entry) => entries.push(entry),
    /** Swaps the waiting transactions for rebased ones; refused once part of the current job has reached Google. */
    replaceEntries(nextEntries) {
      if (job && job.nextPhase > 0) {
        report("replace-refused", { reason: "job-partially-sent", phasesSent: job.nextPhase });
        return false;
      }
      report("entries-replaced", { before: entries.length, after: nextEntries.length, discardedJob: Boolean(job) });
      entries.splice(0, entries.length, ...nextEntries);
      job = null;
      rejectedAttempts = 0;
      return true;
    },
    clear() {
      epoch += 1;
      entries.length = 0;
      job = null;
      rejectedAttempts = 0;
    },
    async drain(syncState, options = {}) {
      if (!entries.length) return { status: "idle" };
      const drainEpoch = epoch;
      try {
        job ??= createJob(syncState);
        return await runJob(syncState, options, drainEpoch);
      } catch (error) {
        if (drainEpoch !== epoch) return { status: "stale" };
        return handleFailure(error);
      }
    },
  };
}

/** Runs `tick` on a timer; every tick, including one that returns early, schedules the next. */
export function createGoogleDocsPoller({
  intervalMs = CONFIG.googleDocs.sync.pollIntervalMs,
  tick,
  timers = { setTimeout: (...args) => globalThis.setTimeout(...args), clearTimeout: (id) => globalThis.clearTimeout(id) },
}) {
  let started = false;
  let running = false;
  let timer = null;

  function cancel() {
    if (timer == null) return;
    timers.clearTimeout(timer);
    timer = null;
  }

  function schedule() {
    if (!started || running) return;
    cancel();
    timer = timers.setTimeout(() => {
      timer = null;
      void trigger();
    }, intervalMs);
  }

  async function trigger() {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch (error) {
      console.error("[gdocsSync] poll tick threw", error);
    } finally {
      running = false;
      schedule();
    }
  }

  return {
    start() {
      started = true;
      schedule();
    },
    stop() {
      started = false;
      cancel();
    },
    schedule,
    cancel,
    trigger,
    get running() {
      return running;
    },
  };
}

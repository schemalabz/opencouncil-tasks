import { archiveKeys, type ArchiveStore, type LayeredArchiveStore } from '../lib/archive/store.js';
import { blobRefs } from '../lib/llm/cacheKey.js';
import { decodeRunFile, encodeRunFile } from '../lib/telemetry/archiveSink.js';
import { redactCallbackToken } from '../lib/telemetry/redact.js';
import type { ReviewBatch } from './review/batch.js';
import type { RunManifest } from './types.js';

export type PublishTally = { copied: number; present: number; missing: string[] };

type Who = { by: string; at?: Date };

const newTally = (): PublishTally => ({ copied: 0, present: 0, missing: [] });

export function addTally(into: PublishTally, from: PublishTally): PublishTally {
    into.copied += from.copied;
    into.present += from.present;
    into.missing.push(...from.missing);
    return into;
}

/** Copies one object unless the target already holds it: blobs, stored responses and recorded runs never change. */
async function copyOnce(key: string, from: ArchiveStore, to: ArchiveStore, tally: PublishTally, contentType?: string, transform?: (b: Buffer) => Buffer): Promise<void> {
    if (await to.exists(key)) { tally.present++; return; }
    const body = await from.get(key);
    if (!body) { tally.missing.push(key); return; }
    await to.put(key, transform ? transform(body) : body, contentType);
    tally.copied++;
}

/** Copies one object the target lacks or holds differently: a batch gains answers, a resumed eval run gains rows. */
async function copyChanged(key: string, from: ArchiveStore, to: ArchiveStore, tally: PublishTally, contentType?: string): Promise<void> {
    const body = await from.get(key);
    if (!body) { tally.missing.push(key); return; }
    if ((await to.get(key))?.equals(body)) { tally.present++; return; }
    await to.put(key, body, contentType);
    tally.copied++;
}

/** Who published first, and when; publishing again leaves it. */
async function recordPublication(key: string, to: ArchiveStore, who: Who): Promise<void> {
    if (await to.exists(key)) return;
    await to.put(key, JSON.stringify({ by: who.by, at: (who.at ?? new Date()).toISOString() }) + '\n', 'application/json');
}

/** The run file with the callback token taken out of its recorded request. */
function redactedRunFile(body: Buffer): Buffer {
    const run = decodeRunFile(body);
    const input = redactCallbackToken(run.run.input);
    if (input === run.run.input) return body;
    return encodeRunFile(
        { run: { ...run.run, input }, phases: run.phases, calls: run.calls },
        { ...run.outcome, ...(run.result !== undefined && { result: run.result }) } as Parameters<typeof encodeRunFile>[1],
    );
}

/**
 * Copies one recorded task run so it reads back complete from `to`: the run file (its
 * callback token removed), the trace index, every blob its calls reference and the
 * stored response of every call it made live. Safe to repeat. A local replay of a shared run
 * stores none of the blobs a shared archive already holds, so they are read from `deps`.
 */
export async function publishTrace(traceId: string, from: ArchiveStore, to: ArchiveStore, who: Who, deps: ArchiveStore = from): Promise<PublishTally> {
    const tally = newTally();
    const index = await from.get(archiveKeys.traceIndex(traceId));
    if (!index) throw new Error(`No archived run with trace id ${traceId} in ${from.url}`);
    const runKey = index.toString('utf8').trim();
    const body = await from.get(runKey);
    if (!body) throw new Error(`Trace ${traceId} points at ${runKey}, which ${from.url} does not hold`);
    const run = decodeRunFile(body, runKey);

    for (const sha of new Set(run.calls.flatMap(c => blobRefs(c.request)))) await copyOnce(archiveKeys.blob(sha), deps, to, tally);
    for (const call of run.calls) {
        // A cache hit stored nothing new; a live call stored its answer under its own call id.
        if (call.response && !call.response.cacheHit) {
            const key = archiveKeys.response(call.cacheKey, call.finishedAt, call.callId);
            if (await deps.exists(key)) await copyOnce(key, deps, to, tally, 'application/json');
        }
    }
    // The index goes last, so an interrupted publish is retried rather than skipped.
    await copyOnce(runKey, from, to, tally, 'application/gzip', redactedRunFile);
    await copyOnce(archiveKeys.traceIndex(traceId), from, to, tally, 'text/plain');
    await recordPublication(archiveKeys.published('traces', traceId), to, who);
    return tally;
}

/** Copies an eval run's files and every task run its results and errors name. Returns its manifest so the caller can warn. */
export async function publishRun(suite: string, runId: string, from: ArchiveStore, to: ArchiveStore, who: Who, deps: ArchiveStore = from): Promise<{ tally: PublishTally; manifest: RunManifest }> {
    const tally = newTally();
    const manifestBody = await from.get(archiveKeys.run(suite, runId, 'manifest.json'));
    if (!manifestBody) throw new Error(`No eval run ${suite}/${runId} in ${from.url}`);
    const traceIds = new Set<string>();
    for (const file of ['results.jsonl', 'errors.jsonl']) {
        const body = await from.get(archiveKeys.run(suite, runId, file));
        if (!body) continue;
        for (const line of body.toString('utf8').split('\n').filter(Boolean)) {
            const traceId = (JSON.parse(line) as { traceId?: string }).traceId;
            if (traceId) traceIds.add(traceId);
        }
    }
    for (const traceId of traceIds) {
        // A row's run can be absent (a case that failed before its task ran); the rest still publishes.
        if (!(await from.exists(archiveKeys.traceIndex(traceId)))) { tally.missing.push(archiveKeys.traceIndex(traceId)); continue; }
        addTally(tally, await publishTrace(traceId, from, to, who, deps));
    }
    for await (const key of from.list(archiveKeys.run(suite, runId, ''))) await copyChanged(key, from, to, tally);
    await recordPublication(archiveKeys.run(suite, runId, 'published.json'), to, who);
    return { tally, manifest: JSON.parse(manifestBody.toString('utf8')) as RunManifest };
}

/**
 * Copies a review batch (its items, page and any answers), the preferences it settled, and
 * the recorded runs and documents `from` holds that its items show beside them.
 */
export async function publishReview(batchId: string, from: ArchiveStore, to: ArchiveStore, who: Who, deps: ArchiveStore = from): Promise<PublishTally> {
    const tally = newTally();
    const batchBody = await from.get(archiveKeys.review(batchId, 'batch.json'));
    if (!batchBody) throw new Error(`No review batch ${batchId} in ${from.url}`);
    const { suite, items } = JSON.parse(batchBody.toString('utf8')) as Pick<ReviewBatch, 'suite' | 'items'>;
    for (const traceId of new Set(items.flatMap(i => (i.evidence.traceId ? [i.evidence.traceId] : [])))) {
        // A run a read archive holds is already shared; one no archive holds leaves its item without a source.
        const index = archiveKeys.traceIndex(traceId);
        if (await from.exists(index)) addTally(tally, await publishTrace(traceId, from, to, who, deps));
        else if (!(await deps.exists(index))) tally.missing.push(index);
    }
    for (const sha of new Set(items.flatMap(i => (i.evidence.pdf?.sha256 ? [i.evidence.pdf.sha256] : [])))) await copyOnce(archiveKeys.blob(sha), deps, to, tally);
    for await (const key of from.list(archiveKeys.review(batchId, ''))) await copyChanged(key, from, to, tally);
    const preferences = archiveKeys.preferences(suite, batchId);
    if (await from.exists(preferences)) await copyChanged(preferences, from, to, tally, 'application/x-ndjson');
    await recordPublication(archiveKeys.published('reviews', batchId), to, who);
    return tally;
}

export type PublishTargets = { write: ArchiveStore; publish: ArchiveStore | null };

/**
 * A case replays its recording on every engineer's machine, so making the case is what
 * shares the recording: one only this machine holds is published first. Returns what
 * was done, for the caller to print.
 */
export async function shareRecording(traceId: string, store: ArchiveStore, targets: PublishTargets, who: Who): Promise<string | null> {
    const key = archiveKeys.traceIndex(traceId);
    const holder = 'whereIs' in store ? await (store as LayeredArchiveStore).whereIs(key) : (await store.exists(key)) ? store : null;
    if (!holder) throw new Error(`No archived run with trace id ${traceId} in ${store.url}`);
    if (holder.url !== targets.write.url) return null;
    if (!targets.publish) {
        throw new Error(`${traceId} is only in your local archive (${targets.write.url}), so a case replaying it would run nowhere else: set ARCHIVE_PUBLISH_URL to share it (docs/evals.md#publishing)`);
    }
    const tally = await publishTrace(traceId, targets.write, targets.publish, who, store);
    return `published ${traceId} to ${targets.publish.url} (${tally.copied} copied, ${tally.present} already there${tally.missing.length ? `, ${tally.missing.length} missing` : ''})`;
}

import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { archiveKeys, fsStore, layeredStore } from '../lib/archive/store.js';
import type { CallRecord } from '../lib/llm/callRecord.js';
import { readArchivedRun, runFileWrites } from '../lib/telemetry/archiveSink.js';
import type { RunState } from '../lib/telemetry/context.js';
import { publishReview, publishRun, publishTrace, shareRecording } from './publish.js';

const tmpStore = () => fsStore(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-')));
const who = { by: 'tester', at: new Date('2026-11-29T23:00:00Z') };
const TRACE = 'ab'.repeat(16);

function call(id: string, cacheHit: boolean): CallRecord {
    return {
        v: 1, callId: id, label: 'speaker-identification', cacheKey: `ck${id}`, startedAt: '2026-11-29T22:00:00.000Z', finishedAt: '2026-11-29T22:00:01.000Z',
        request: {
            model: 'm', max_tokens: 10, system: { hash: 'sys1' }, output_config: { format: { type: 'json_schema', schema: { hash: 'schema1' } } },
            messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'blob', sha256: 'pdf1', media_type: 'application/pdf', bytes: 3 } }] }],
        },
        response: { servedModel: 'm', stopReason: 'end_turn', text: 'ok', usage: {}, latencyMs: 1, batchMode: false, cacheHit },
    } as unknown as CallRecord;
}

async function seed() {
    const local = tmpStore();
    const state: RunState = {
        run: { traceId: TRACE, taskType: 'fixTranscript', taskVersion: 1, taskId: 't', env: 'eval', startedAt: '2026-11-29T22:00:00.000Z', by: 'tester',
            input: { callbackUrl: 'https://opencouncil.gr/api/cities/c/meetings/m/taskStatuses/s?token=secret' } },
        phases: [],
        calls: [call('live', false), call('hit', true)],
    };
    for (const w of await runFileWrites(state, { status: 'success', result: { fixed: true }, endedAt: '2026-11-29T22:01:00.000Z' })) await local.put(w.key, w.body);
    for (const b of ['sys1', 'schema1', 'pdf1']) await local.put(archiveKeys.blob(b), b);
    await local.put(archiveKeys.response('cklive', '2026-11-29T22:00:01.000Z', 'live'), '{}');
    return local;
}

describe('publishTrace', () => {
    it('copies a run so it reads back complete from the target alone, without its callback token', async () => {
        const local = await seed(), team = tmpStore();
        const tally = await publishTrace(TRACE, local, team, who);

        expect(tally).toEqual({ copied: 6, present: 0, missing: [] });
        const back = await readArchivedRun(TRACE, layeredStore(tmpStore(), [team]));
        expect(back?.result).toEqual({ fixed: true });
        expect(back?.calls).toHaveLength(2);
        expect(back?.run.input).toEqual({ callbackUrl: 'https://opencouncil.gr/api/cities/c/meetings/m/taskStatuses/s' });
        for (const b of ['sys1', 'schema1', 'pdf1']) expect(await team.exists(archiveKeys.blob(b))).toBe(true);
        expect(await team.exists(archiveKeys.response('cklive', '2026-11-29T22:00:01.000Z', 'live'))).toBe(true);
        expect(JSON.parse((await team.get(archiveKeys.published('traces', TRACE)))!.toString())).toEqual({ by: 'tester', at: '2026-11-29T23:00:00.000Z' });
    });

    it('copies nothing the second time', async () => {
        const local = await seed(), team = tmpStore();
        await publishTrace(TRACE, local, team, who);
        expect(await publishTrace(TRACE, local, team, who)).toEqual({ copied: 0, present: 6, missing: [] });
    });

    it('copies the blobs a read layer holds, as a local replay of a production run references them', async () => {
        const production = await seed(), local = tmpStore(), team = tmpStore();
        for (const key of [archiveKeys.traceIndex(TRACE), (await production.get(archiveKeys.traceIndex(TRACE)))!.toString().trim()]) await local.put(key, (await production.get(key))!);
        const tally = await publishTrace(TRACE, local, team, who, layeredStore(local, [production]));

        expect(tally.missing).toEqual([]);
        for (const b of ['sys1', 'schema1', 'pdf1']) expect(await team.exists(archiveKeys.blob(b))).toBe(true);
    });

    it('names the archive it looked in when the trace is not there', async () => {
        const local = tmpStore();
        await expect(publishTrace(TRACE, local, tmpStore(), who)).rejects.toThrow(local.url);
    });
});

describe('publishRun', () => {
    it('copies the run files and every task run its results name', async () => {
        const local = await seed(), team = tmpStore();
        await local.put(archiveKeys.run('fix.transcript', 'r1', 'manifest.json'), JSON.stringify({ runId: 'r1', gitDirty: true }));
        await local.put(archiveKeys.run('fix.transcript', 'r1', 'results.jsonl'), JSON.stringify({ caseId: 'c', traceId: TRACE }) + '\n');
        const { tally, manifest } = await publishRun('fix.transcript', 'r1', local, team, who);
        expect(manifest.gitDirty).toBe(true);
        expect(tally.missing).toEqual([]);
        expect(await team.exists(archiveKeys.run('fix.transcript', 'r1', 'results.jsonl'))).toBe(true);
        expect(await team.exists(archiveKeys.run('fix.transcript', 'r1', 'published.json'))).toBe(true);
        expect(await readArchivedRun(TRACE, team)).not.toBeNull();
    });
});

describe('publishReview', () => {
    it('copies the batch and the preferences it settled', async () => {
        const local = tmpStore(), team = tmpStore();
        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify({ id: 'rv1', suite: 'summarize.contributions', items: [] }));
        await local.put(archiveKeys.review('rv1', 'page.html'), '<p>');
        await local.put(archiveKeys.preferences('summarize.contributions', 'rv1'), '{}\n');
        expect(await publishReview('rv1', local, team, who)).toEqual({ copied: 3, present: 0, missing: [] });
        expect(await team.exists(archiveKeys.published('reviews', 'rv1'))).toBe(true);
    });

    it('copies the recorded runs and documents its items show beside them', async () => {
        const local = await seed(), team = tmpStore();
        await local.put(archiveKeys.blob('doc1'), 'doc1');
        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify({
            id: 'rv1', suite: 'fix.transcript',
            items: [{ id: 'i1', evidence: { traceId: TRACE, pdf: { sha256: 'doc1', page: 1 } } }, { id: 'i2', evidence: { traceId: TRACE } }],
        }));
        const tally = await publishReview('rv1', local, team, who);

        expect(tally.missing).toEqual([]);
        expect(await readArchivedRun(TRACE, team)).not.toBeNull();
        expect(await team.exists(archiveKeys.blob('doc1'))).toBe(true);
    });
});

describe('shareRecording', () => {
    it('does nothing for a recording a shared archive holds', async () => {
        const local = tmpStore(), production = await seed(), team = tmpStore();
        expect(await shareRecording(TRACE, layeredStore(local, [production]), { write: local, publish: team }, who)).toBeNull();
        expect(await team.exists(archiveKeys.traceIndex(TRACE))).toBe(false);
    });

    it('publishes a recording only this machine holds', async () => {
        const local = await seed(), team = tmpStore();
        expect(await shareRecording(TRACE, layeredStore(local, [team]), { write: local, publish: team }, who)).toMatch(/^published .* to file:/);
        expect(await team.exists(archiveKeys.traceIndex(TRACE))).toBe(true);
    });

    it('refuses, naming the setting, when there is nowhere to publish', async () => {
        const local = await seed();
        await expect(shareRecording(TRACE, local, { write: local, publish: null }, who)).rejects.toThrow(/ARCHIVE_PUBLISH_URL/);
    });
});

describe('publishTrace, interrupted', () => {
    it('leaves no trace index in the target until the run file has landed, so a retry completes it', async () => {
        const local = await seed(), team = tmpStore();
        let failRunFile = true;
        const flaky = { ...team, put: async (key: string, body: Buffer | string, contentType?: string) => {
            if (failRunFile && key.endsWith('.jsonl.gz')) throw new Error('connection reset');
            return team.put(key, body, contentType);
        } };
        await expect(publishTrace(TRACE, local, flaky, who)).rejects.toThrow(/connection reset/);
        expect(await team.exists(archiveKeys.traceIndex(TRACE))).toBe(false);

        failRunFile = false;
        await publishTrace(TRACE, local, flaky, who);
        expect((await readArchivedRun(TRACE, team))?.result).toEqual({ fixed: true });
    });
});

describe('publishRun, partial', () => {
    it('publishes the runs errors.jsonl names and lists a row whose run is absent, publishing the rest', async () => {
        const local = await seed(), team = tmpStore();
        const absent = 'cd'.repeat(16);
        await local.put(archiveKeys.run('fix.transcript', 'r2', 'manifest.json'), JSON.stringify({ runId: 'r2' }));
        await local.put(archiveKeys.run('fix.transcript', 'r2', 'results.jsonl'), JSON.stringify({ caseId: 'a', traceId: absent }) + '\n' + JSON.stringify({ caseId: 'b' }) + '\n');
        await local.put(archiveKeys.run('fix.transcript', 'r2', 'errors.jsonl'), JSON.stringify({ caseId: 'c', traceId: TRACE, error: 'boom' }) + '\n');

        const { tally } = await publishRun('fix.transcript', 'r2', local, team, who);

        expect(tally.missing).toEqual([archiveKeys.traceIndex(absent)]);
        expect(await readArchivedRun(TRACE, team)).not.toBeNull();
        expect(JSON.parse((await team.get(archiveKeys.run('fix.transcript', 'r2', 'published.json')))!.toString())).toEqual({ by: 'tester', at: '2026-11-29T23:00:00.000Z' });
    });
});

describe('publishReview, a run no archive holds', () => {
    it('lists it as missing, as publishRun does', async () => {
        const local = tmpStore(), team = tmpStore(), production = tmpStore();
        const absent = 'ef'.repeat(16);
        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify({ id: 'rv1', suite: 'fix.transcript', items: [{ id: 'i1', evidence: { traceId: absent } }] }));
        const tally = await publishReview('rv1', local, team, who, layeredStore(local, [production]));
        expect(tally.missing).toEqual([archiveKeys.traceIndex(absent)]);
    });

    it('leaves alone a run a read archive already holds', async () => {
        const production = await seed(), local = tmpStore(), team = tmpStore();
        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify({ id: 'rv1', suite: 'fix.transcript', items: [{ id: 'i1', evidence: { traceId: TRACE } }] }));
        expect(await publishReview('rv1', local, team, who, layeredStore(local, [production]))).toEqual({ copied: 1, present: 0, missing: [] });
    });
});

describe('publishing again', () => {
    it('carries a batch answered since the first publish', async () => {
        const local = tmpStore(), team = tmpStore();
        const batch = { id: 'rv1', suite: 'summarize.contributions', status: 'open', items: [] };
        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify(batch));
        await local.put(archiveKeys.review('rv1', 'page.html'), '<p>');
        await publishReview('rv1', local, team, who);

        await local.put(archiveKeys.review('rv1', 'batch.json'), JSON.stringify({ ...batch, status: 'submitted' }));
        await local.put(archiveKeys.review('rv1', 'results.json'), '{}');
        expect(await publishReview('rv1', local, team, who)).toEqual({ copied: 2, present: 1, missing: [] });
        expect(JSON.parse((await team.get(archiveKeys.review('rv1', 'batch.json')))!.toString()).status).toBe('submitted');
    });

    it('carries the rows an eval run gained since the first publish', async () => {
        const local = tmpStore(), team = tmpStore();
        const file = (name: string) => archiveKeys.run('fix.transcript', 'r1', name);
        await local.put(file('manifest.json'), JSON.stringify({ runId: 'r1', status: 'incomplete' }));
        await local.put(file('results.jsonl'), JSON.stringify({ caseId: 'a' }) + '\n');
        await publishRun('fix.transcript', 'r1', local, team, who);

        await local.put(file('manifest.json'), JSON.stringify({ runId: 'r1', status: 'complete' }));
        await local.put(file('results.jsonl'), JSON.stringify({ caseId: 'a' }) + '\n' + JSON.stringify({ caseId: 'b' }) + '\n');
        await publishRun('fix.transcript', 'r1', local, team, who);

        expect(JSON.parse((await team.get(file('manifest.json')))!.toString()).status).toBe('complete');
        expect((await team.get(file('results.jsonl')))!.toString().trim().split('\n')).toHaveLength(2);
    });

    it('keeps the record of who published first', async () => {
        const local = await seed(), team = tmpStore();
        await publishTrace(TRACE, local, team, who);
        await publishTrace(TRACE, local, team, { by: 'someone-else', at: new Date('2026-12-01T00:00:00Z') });
        expect(JSON.parse((await team.get(archiveKeys.published('traces', TRACE)))!.toString())).toEqual({ by: 'tester', at: '2026-11-29T23:00:00.000Z' });
    });
});

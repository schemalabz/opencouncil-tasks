import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { DuplicateTaskIdError, TaskManager, taskManager } from './TaskManager.js';
import { Task } from '../tasks/pipeline.js';
import mediaContract from '../../scripts/fixtures/media-contract.json' with { type: 'json' };
import { MediaDownloadError } from '../tasks/utils/mediaSource.js';
import type { FixTranscriptRequest } from '../types.js';
import { abortableSleep, getTaskControl, throwIfCancelled } from './taskControl.js';
import { createLogger, structureConsole } from './structuredConsole.js';
import { getRunState } from './telemetry/context.js';
import { withPhaseSpan } from './observability.js';
import { configureSinks } from './telemetry/telemetry.js';
import type { RunState } from './telemetry/context.js';
import { defineTask } from '../tasks/defineTask.js';

// serveTask is the funnel every task endpoint goes through, so the callback
// URL check belongs to it rather than to any one route.
const buildRequest = (body: unknown) =>
    ({ path: '/someTask', body } as express.Request<{}, {}, any>);

const buildResponse = () => {
    const res = { statusCode: 0, body: undefined as unknown } as any;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (payload: unknown) => { res.body = payload; return res; };
    return res;
};

describe('serveTask callback URL validation', () => {
    const neverRuns = vi.fn(async () => ({}));
    const handler = taskManager.serveTask(neverRuns as any);

    it.each([
        ['missing', {}],
        ['empty', { callbackUrl: '' }],
        ['not a URL', { callbackUrl: 'not-a-url' }],
        ['wrong scheme', { callbackUrl: 'ftp://example.com/cb' }],
    ])('rejects a %s callback URL without starting the task', (_label, body) => {
        const res = buildResponse();

        handler(buildRequest(body), res);

        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Invalid callback URL' });
        expect(neverRuns).not.toHaveBeenCalled();
    });

    it('accepts a callback URL carrying an authentication token', () => {
        const runTask = vi.spyOn(taskManager, 'runTaskWithCallback')
            .mockReturnValue({ taskId: 'task_test_1', completion: Promise.resolve() });
        const res = buildResponse();
        const callbackUrl = 'https://opencouncil.gr/api/cities/athens/meetings/m1/taskStatuses/t1?token=abc123';

        handler(buildRequest({ callbackUrl }), res);

        expect(res.statusCode).toBe(202);
        expect(res.body.taskId).toBe('task_test_1');
        expect(runTask).toHaveBeenCalledWith(expect.anything(), { callbackUrl }, callbackUrl, 'someTask', undefined);
        runTask.mockRestore();
    });
});

// Collects the JSON bodies of every callback the manager sends.
function stubCallbacks(): { payloads: any[] } {
    const collected = { payloads: [] as any[] };
    vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
        collected.payloads.push(JSON.parse(init.body));
        return new Response('ok');
    }));
    return collected;
}

// A task that sleeps cooperatively in small steps, observing cancellation.
const slowTask: Task<{ steps: number }, string> = async (args, onProgress) => {
    for (let i = 0; i < args.steps; i++) {
        onProgress(`step-${i}`, (i / args.steps) * 100);
        await abortableSleep(50, getTaskControl()?.cancel.signal);
        throwIfCancelled();
    }
    return 'done';
};

describe('TaskManager cancellation', () => {

    beforeEach(() => vi.unstubAllGlobals());

    it('returns a taskId at submission and reports it in updates', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 1 }, 'http://cb', 'test');
        expect(taskId).toMatch(/^task_[0-9a-f]{8}_\d+$/);
        expect(manager.getTaskUpdates()[0].taskId).toBe(taskId);
        await completion;
    });

    it('cancelling a running task sends a cancelled callback and frees the slot', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(2);
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 100 }, 'http://cb', 'test');

        await new Promise(resolve => setTimeout(resolve, 60)); // let it start
        expect(manager.cancelTask(taskId)).toBe('cancelling');
        await completion;

        const terminal = callbacks.payloads.at(-1);
        expect(terminal.status).toBe('cancelled');
        expect(terminal).not.toHaveProperty('mediaFailure');
        expect(manager.getTaskUpdates()).toHaveLength(0);
    });

    it('cancelling a queued task dequeues it and sends a cancelled callback', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(1); // capacity 1 → second task queues
        const first = manager.runTaskWithCallback(slowTask, { steps: 5 }, 'http://cb1', 'test');
        const second = manager.runTaskWithCallback(slowTask, { steps: 5 }, 'http://cb2', 'test');

        expect(manager.getQueuedTasksCount()).toBe(1);
        expect(manager.cancelTask(second.taskId)).toBe('cancelled');
        expect(manager.getQueuedTasksCount()).toBe(0);

        const cancelledCallback = callbacks.payloads.find(p => p.status === 'cancelled');
        expect(cancelledCallback).toBeDefined();

        manager.cancelTask(first.taskId);
        await Promise.all([first.completion, second.completion]);
    });

    it('cancelTask returns null for unknown ids', () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        expect(manager.cancelTask('task_999')).toBeNull();
    });

    it('promoteTask flips llmMode to streaming and aborts the promote signal', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        let observedMode: string | undefined;
        let observedPromoteAborted: boolean | undefined;
        const probeTask: Task<{}, string> = async (_args, _onProgress) => {
            await abortableSleep(100, getTaskControl()?.promote.signal);
            observedMode = getTaskControl()?.llmMode;
            observedPromoteAborted = getTaskControl()?.promote.signal.aborted;
            return 'ok';
        };
        const { taskId, completion } = manager.runTaskWithCallback(probeTask, {}, 'http://cb', 'test');
        expect(manager.promoteTask(taskId)).toBe('promoted');
        await completion;
        expect(observedMode).toBe('streaming');
        expect(observedPromoteAborted).toBe(true);
        expect(manager.promoteTask('task_999')).toBeNull();
    });

    it('a non-cancellation error still reports status error', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(2);
        const failingTask: Task<{}, string> = async () => { throw new Error('boom'); };
        const { completion } = manager.runTaskWithCallback(failingTask, {}, 'http://cb', 'test');
        await completion;
        expect(callbacks.payloads.at(-1).status).toBe('error');
        expect(callbacks.payloads.at(-1).error).toBe('boom');
    });

    it('logs a task error before its error callback, so a slow delivery does not hold the line back', async () => {
        const order: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
            order.push(`callback ${JSON.parse(init.body).status}`);
            return new Response('ok');
        }));
        const error = vi.spyOn(console, 'error').mockImplementation((message: unknown) => { order.push(String(message)); });
        const manager = new TaskManager(2);
        const failingTask: Task<{}, string> = async () => { throw new Error('boom'); };
        await manager.runTaskWithCallback(failingTask, {}, 'http://cb', 'test').completion;
        error.mockRestore();
        expect(order.slice(-2)).toEqual(['Error in task:', 'callback error']);
    });

    it('names the running tasks with their trace ids, for a crash line', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 2 }, 'http://cb', 'test');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(manager.describeRunningTasks()).toMatch(new RegExp(`^test ${taskId} \\(trace_id [0-9a-f]{32}\\)$`));
        await completion;
        expect(manager.describeRunningTasks()).toBe('');
    });

    it('a task that only reports progress is cancelled at the onProgress checkpoint', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(2);
        const progressOnlyTask: Task<{}, string> = async (_args, onProgress) => {
            for (let i = 0; i < 100; i++) {
                onProgress(`step-${i}`, i);
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            return 'done';
        };
        const { taskId, completion } = manager.runTaskWithCallback(progressOnlyTask, {}, 'http://cb', 'test');
        await new Promise(resolve => setTimeout(resolve, 30));
        manager.cancelTask(taskId);
        await completion;
        expect(callbacks.payloads.at(-1).status).toBe('cancelled');
    });

    it('two queued tasks both complete with success callbacks', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(1); // capacity 1 → second task queues
        const shortTask: Task<{}, string> = async (_args, onProgress) => {
            onProgress('working', 50);
            await new Promise(resolve => setTimeout(resolve, 20));
            return 'done';
        };
        const first = manager.runTaskWithCallback(shortTask, {}, 'http://cb1', 'test');
        const second = manager.runTaskWithCallback(shortTask, {}, 'http://cb2', 'test');
        await Promise.all([first.completion, second.completion]);
        const successes = callbacks.payloads.filter(p => p.status === 'success');
        expect(successes).toHaveLength(2);
    });

    it('classifies a cancel that surfaces as a wrapped SDK error as cancelled', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(2);
        const sdkLikeTask: Task<{}, string> = async () => {
            const signal = getTaskControl()!.cancel.signal;
            await abortableSleep(5_000, signal);
            // Simulates the SDK's APIUserAbortError: a plain Error, not TaskCancelledError
            throw new Error('Request was aborted.');
        };
        const { taskId, completion } = manager.runTaskWithCallback(sdkLikeTask, {}, 'http://cb', 'test');
        await new Promise(resolve => setTimeout(resolve, 20));
        manager.cancelTask(taskId);
        await completion;
        expect(callbacks.payloads.at(-1).status).toBe('cancelled');
    });
});

// ---------------------------------------------------------------------------
// PROPOSED
// ---------------------------------------------------------------------------

describe('TaskManager cancellation (proposed)', () => {

    beforeEach(() => vi.unstubAllGlobals());
    afterEach(() => vi.unstubAllEnvs());

    it('a cancel landing during the initial callback stops the task before its body runs', async () => {
        const manager = new TaskManager(2);
        const payloads: any[] = [];
        const body = vi.fn(async () => 'done');
        // The initial "initializing" callback is a deterministic hook into the window
        // between the task being registered and its body being entered — no sleeps.
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
            const payload = JSON.parse(init.body);
            payloads.push(payload);
            if (payload.stage === 'initializing') {
                expect(manager.cancelTask(payload.taskId)).toBe('cancelling');
            }
            return new Response('ok');
        }));

        const { completion } = manager.runTaskWithCallback(body as any, {}, 'http://cb', 'test');
        await completion;

        expect(body).not.toHaveBeenCalled();
        expect(payloads.at(-1)).toMatchObject({ status: 'cancelled', stage: 'cancelled' });
    });

    it('a cancelled task reports no error and the /tasks view empties', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(2);
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 100 }, 'http://cb', 'test');

        expect(manager.cancelTask(taskId)).toBe('cancelling');
        await completion;

        const terminal = callbacks.payloads.at(-1);
        expect(terminal).toMatchObject({ status: 'cancelled', stage: 'cancelled', taskId });
        // A cancellation is not a failure: an error string here would show up as one downstream.
        expect(terminal.error).toBeUndefined();
        expect(manager.getTaskUpdates()).toHaveLength(0);
    });

    it('cancelling a queued task cancels that task, not the running one', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(1);
        const first = manager.runTaskWithCallback(slowTask, { steps: 5 }, 'http://cb1', 'test');
        const second = manager.runTaskWithCallback(slowTask, { steps: 5 }, 'http://cb2', 'test');

        expect(manager.cancelTask(second.taskId)).toBe('cancelled');

        const cancelled = callbacks.payloads.filter(p => p.status === 'cancelled');
        expect(cancelled).toHaveLength(1);
        expect(cancelled[0]).toMatchObject({ taskId: second.taskId, taskType: 'test', stage: 'cancelled' });
        expect(manager.getTaskUpdates().map(t => t.taskId)).toEqual([first.taskId]);

        manager.cancelTask(first.taskId);
        await Promise.all([first.completion, second.completion]);
    });

    it('promotion is visible on the /tasks view, not just inside the task', async () => {
        stubCallbacks();
        vi.stubEnv('BATCH_FIRST', 'true');
        const manager = new TaskManager(2);
        const probe: Task<{}, string> = async () => {
            await abortableSleep(5_000, getTaskControl()?.promote.signal);
            return 'ok';
        };
        const { taskId, completion } = manager.runTaskWithCallback(probe, {}, 'http://cb', 'test');

        expect(manager.getTaskUpdates()[0].llmMode).toBe('batch');
        manager.promoteTask(taskId);
        expect(manager.getTaskUpdates()[0].llmMode).toBe('streaming');

        await completion;
    });
});

describe('task ids derived from the callback URL', () => {

    beforeEach(() => vi.unstubAllGlobals());

    const callbackUrl = 'https://opencouncil.gr/api/cities/athens/meetings/m1/taskStatuses/clx123?token=abc';

    // Resolves only when the test lets it, so a submission is provably still
    // running when the duplicate arrives — no reliance on timing.
    const gatedTask = (): { task: Task<{}, string>; release: () => void } => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        return { task: async () => { await gate; return 'ok'; }, release };
    };

    it('addresses the task by the caller task status id', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 1 }, callbackUrl, 'test');

        expect(taskId).toBe('clx123');
        expect(manager.getTaskUpdates()[0].taskId).toBe('clx123');
        await completion;
    });

    it('generates an id when the callback URL carries no task status', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const local = 'http://localhost:3000/callback/cities/dev/meetings/observability-check';
        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 1 }, local, 'test');

        expect(taskId).toMatch(/^task_[0-9a-f]{8}_\d+$/);
        await completion;
    });

    it('refuses to run a second task under an id already in flight', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const { task, release } = gatedTask();
        manager.runTaskWithCallback(task, {}, callbackUrl, 'test');

        expect(() => manager.runTaskWithCallback(task, {}, callbackUrl, 'test')).toThrow(DuplicateTaskIdError);

        release();
        await new Promise(resolve => setTimeout(resolve, 10));
    });

    it('answers a duplicate submission with 409 and starts nothing', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        const { task, release } = gatedTask();
        const handler = manager.serveTask(task);

        const first = buildResponse();
        handler(buildRequest({ callbackUrl }), first);
        const second = buildResponse();
        handler(buildRequest({ callbackUrl }), second);

        expect(first.statusCode).toBe(202);
        expect(first.body.taskId).toBe('clx123');
        expect(second.statusCode).toBe(409);
        expect(manager.getTaskUpdates()).toHaveLength(1);

        release();
        await new Promise(resolve => setTimeout(resolve, 10));
    });

    it('frees the id once the task finishes', async () => {
        stubCallbacks();
        const manager = new TaskManager(2);
        await manager.runTaskWithCallback(slowTask, { steps: 1 }, callbackUrl, 'test').completion;

        const { taskId, completion } = manager.runTaskWithCallback(slowTask, { steps: 1 }, callbackUrl, 'test');
        expect(taskId).toBe('clx123');
        await completion;
    });
});


describe('serveTask language validation', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each(['xx', 'not_a_language', '', 'und', 'mul', 'zxx', null, 42, {}, ['el'], { toString: 'el' }].map((value): [unknown] => [value]))('rejects explicit invalid language %j before enqueueing', (cityLanguage) => {
        const manager = new TaskManager(1);
        const run = vi.spyOn(manager, 'runTaskWithCallback').mockReturnValue({ taskId: 'unused', completion: Promise.resolve() });
        const task = vi.fn(async () => ({}));
        const res = buildResponse();
        manager.serveTask(task)(buildRequest({ callbackUrl: 'https://example.com/cb', cityLanguage }), res);
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: expect.stringContaining('content language') });
        expect(run).not.toHaveBeenCalled();
        expect(task).not.toHaveBeenCalled();
    });

    it.each([undefined, 'el', 'bs', 'bos', 'pt-BR', 'sr-Latn'])('accepts omitted or supported language %s, including tasks without language', (cityLanguage) => {
        const manager = new TaskManager(1);
        const run = vi.spyOn(manager, 'runTaskWithCallback').mockReturnValue({ taskId: 'accepted', completion: Promise.resolve() });
        const body = { callbackUrl: 'https://example.com/cb', ...(cityLanguage === undefined ? {} : { cityLanguage }) };
        const res = buildResponse();
        manager.serveTask(vi.fn(async () => ({})))(buildRequest(body), res);
        expect(res.statusCode).toBe(202);
        expect(run).toHaveBeenCalledWith(expect.any(Function), body, body.callbackUrl, 'someTask', undefined);
    });

    it.each(['prefecture', '', 'Region', null, 1, {}].map((value): [unknown] => [value]))('rejects the unknown authority type %j before enqueueing', (authorityType) => {
        const manager = new TaskManager(1);
        const run = vi.spyOn(manager, 'runTaskWithCallback').mockReturnValue({ taskId: 'unused', completion: Promise.resolve() });
        const res = buildResponse();
        manager.serveTask(vi.fn(async () => ({})))(buildRequest({ callbackUrl: 'https://example.com/cb', authorityType }), res);
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: expect.stringContaining('authority type') });
        expect(run).not.toHaveBeenCalled();
    });

    it.each([undefined, 'municipality', 'region'])('accepts the omitted or known authority type %s', (authorityType) => {
        const manager = new TaskManager(1);
        const run = vi.spyOn(manager, 'runTaskWithCallback').mockReturnValue({ taskId: 'accepted', completion: Promise.resolve() });
        const body = { callbackUrl: 'https://example.com/cb', ...(authorityType === undefined ? {} : { authorityType }) };
        const res = buildResponse();
        manager.serveTask(vi.fn(async () => ({})))(buildRequest(body), res);
        expect(res.statusCode).toBe(202);
        expect(run).toHaveBeenCalledWith(expect.any(Function), body, body.callbackUrl, 'someTask', undefined);
    });

    it('rejects an invalid empty transcript correction before its early success path', async () => {
        const { fixTranscript } = await import('../tasks/fixTranscript.js');
        const manager = new TaskManager(1);
        const run = vi.spyOn(manager, 'runTaskWithCallback').mockReturnValue({ taskId: 'unused', completion: Promise.resolve() });
        const res = buildResponse();
        const body: FixTranscriptRequest = { callbackUrl: 'https://example.com/cb', cityLanguage: 'xx', transcript: [], people: [], topicLabels: [], cityName: 'Test city', administrativeBodyName: 'Council', date: '2026-10-31' };
        const req = buildRequest(body);
        Object.defineProperty(req, 'path', { value: '/fixTranscript' });
        manager.serveTask(fixTranscript)(req, res);
        expect(res.statusCode).toBe(400);
        expect(run).not.toHaveBeenCalled();
    });
});


describe('TaskManager media failure callbacks', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([mediaContract.permanentUpdate, mediaContract.retryableUpdate])(
        'preserves structured media failures alongside the legacy error text: $mediaFailure.reason', async (expected) => {
            const callbacks = stubCallbacks();
            const manager = new TaskManager(1);
            const task: Task<{}, never> = async () => { throw new MediaDownloadError(new Error(expected.error)); };
            const { completion } = manager.runTaskWithCallback(task, {}, 'http://cb', 'transcribe', 6);
            await completion;
            expect(callbacks.payloads.at(-1)).toMatchObject(expected);
        },
    );

    it('does not classify arbitrary task failures as media problems', async () => {
        const callbacks = stubCallbacks();
        const manager = new TaskManager(1);
        const { completion } = manager.runTaskWithCallback(async () => { throw new Error('ASR failed'); }, {}, 'http://cb', 'transcribe', 6);
        await completion;
        expect(callbacks.payloads.at(-1)).not.toHaveProperty('mediaFailure');
    });
});

describe('TaskManager log fields', () => {
    const METHODS = ['debug', 'log', 'info', 'warn', 'error'] as const;
    let restore: (() => void) | undefined;
    afterEach(() => { restore?.(); restore = undefined; vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    // The records that console calls give in JSON mode (LOG_FORMAT=json).
    function captureConsole() {
        const lines: string[] = [];
        const saved = METHODS.map(m => console[m]);
        restore = () => METHODS.forEach((m, i) => { console[m] = saved[i]; });
        structureConsole(createLogger(new Writable({ write(c, _e, done) { lines.push(String(c)); done(); } })));
        return () => lines.map(l => JSON.parse(l) as Record<string, unknown>);
    }

    it.each([
        ['succeeds', async () => 'done'],
        ['fails', async () => { throw new Error('boom'); }],
    ])('gives every callback line of a task that %s the run trace id, task and meeting', async (_l, body) => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
        const records = captureConsole();
        let runTrace: string | undefined;
        let described = '';
        const manager = new TaskManager(2);
        const task: Task<{}, string> = async () => {
            runTrace = getRunState()?.run.traceId;
            described = manager.describeRunningTasks();
            return body();
        };
        const url = 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/t1?token=x';
        await manager.runTaskWithCallback(task, {}, url, 'summarize').completion;
        restore?.(); restore = undefined;

        expect(runTrace).toMatch(/^[0-9a-f]{32}$/);
        expect(described).toContain(`(trace_id ${runTrace})`);
        const callbackLines = records().filter(r => /callback|Error in task/.test(String(r.msg)));
        expect(callbackLines.length).toBeGreaterThanOrEqual(2);
        for (const r of callbackLines) {
            expect(r).toMatchObject({ trace_id: runTrace, 'task.type': 'summarize', 'task.id': 't1', meeting: 'chania/aug24_2026' });
        }
    });

    it('gives a line inside a phase the phase span id and the run trace id', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
        const records = captureConsole();
        let runTrace: string | undefined;
        let spanId: string | undefined;
        const manager = new TaskManager(2);
        const task: Task<{}, string> = async () => withPhaseSpan('Phase 1', async () => {
            runTrace = getRunState()?.run.traceId;
            spanId = getRunState()?.phase?.id;
            console.log('inside the phase');
            return 'done';
        });
        await manager.runTaskWithCallback(task, {}, 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/t1?token=x', 'summarize').completion;
        restore?.(); restore = undefined;

        expect(spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(records().find(r => r.msg === 'inside the phase')).toMatchObject({
            trace_id: runTrace, span_id: spanId, 'task.type': 'summarize', 'task.id': 't1', meeting: 'chania/aug24_2026',
        });
    });

    it('gives every line of a queued task, from its queued line on, its own run trace id, task and meeting', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
        const records = captureConsole();
        const manager = new TaskManager(1);
        const runTraces: Record<string, string | undefined> = {};
        const slow: Task<{}, string> = async () => {
            const run = getRunState()?.run;
            if (run) runTraces[run.taskId] = run.traceId;
            await new Promise(r => setTimeout(r, 30));
            return 'done';
        };
        const first = manager.runTaskWithCallback(slow, {}, 'https://opencouncil.gr/api/cities/chania/meetings/m1/taskStatuses/a1?token=x', 'summarize');
        const second = manager.runTaskWithCallback(slow, {}, 'https://opencouncil.gr/api/cities/chania/meetings/m2/taskStatuses/b2?token=x', 'summarize');
        await Promise.all([first.completion, second.completion]);
        restore?.(); restore = undefined;

        expect(runTraces.b2).toMatch(/^[0-9a-f]{32}$/);
        expect(runTraces.b2).not.toBe(runTraces.a1);
        const lines = records().filter(r => /\bb2\b/.test(String(r.msg)));
        expect(lines.map(r => r.msg)).toEqual(expect.arrayContaining([
            expect.stringMatching(/queued as b2/),
            expect.stringMatching(/^Sending processing callback .*\/b2$/),
            expect.stringMatching(/^Sending success callback .*\/b2$/),
        ]));
        for (const r of lines) {
            expect(r).toMatchObject({ trace_id: runTraces.b2, 'task.type': 'summarize', 'task.id': 'b2', meeting: 'chania/m2' });
        }
    });

    it('gives every line of a task cancelled in the queue its task, meeting and one trace id, retries and UNRECOVERABLE line included', async () => {
        // A data dir under a file: the payload cannot be saved, so delivery ends UNRECOVERABLE.
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-fields-'));
        const file = path.join(tmp, 'not-a-dir');
        fs.writeFileSync(file, '');
        vi.stubEnv('DATA_DIR', path.join(file, 'data'));
        let cancelAttempts = 0;
        vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
            if (JSON.parse(init.body).status !== 'cancelled') return new Response('ok');
            // One retryable failure, then one that is not: a retry line, then the UNRECOVERABLE line.
            return new Response('no', { status: ++cancelAttempts === 1 ? 503 : 400 });
        }));
        const records = captureConsole();
        const manager = new TaskManager(1);
        let release!: () => void;
        const blocking: Task<{}, string> = () => new Promise(resolve => { release = () => resolve('done'); });
        const first = manager.runTaskWithCallback(blocking, {}, 'https://opencouncil.gr/api/cities/chania/meetings/m1/taskStatuses/a1?token=x', 'summarize');
        await new Promise(r => setTimeout(r, 10));
        const start = records().length;
        const second = manager.runTaskWithCallback(blocking, {}, 'https://opencouncil.gr/api/cities/chania/meetings/m2/taskStatuses/b2?token=x', 'summarize');
        expect(manager.cancelTask(second.taskId)).toBe('cancelled');
        await second.completion;
        const lines = records().slice(start);
        release();
        await first.completion;
        restore?.(); restore = undefined;
        fs.rmSync(tmp, { recursive: true });

        expect(lines.map(r => String(r.msg))).toEqual(expect.arrayContaining([
            expect.stringMatching(/queued as b2/),
            expect.stringMatching(/^Sending processing callback/),
            expect.stringMatching(/^Sending cancelled callback/),
            expect.stringMatching(/retrying in 1s/),
            expect.stringMatching(/^UNRECOVERABLE /),
        ]));
        const traceId = lines[0].trace_id;
        expect(traceId).toMatch(/^[0-9a-f]{32}$/);
        for (const r of lines) {
            expect(r).toMatchObject({ trace_id: traceId, 'task.type': 'summarize', 'task.id': 'b2', meeting: 'chania/m2' });
        }
    });
});

describe('the record of a run', () => {
    const recorded: RunState[] = [];
    beforeEach(() => {
        recorded.length = 0;
        configureSinks([{ name: 'capture', onRunEnd: state => { recorded.push(state); } }]);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
        vi.spyOn(console, 'error').mockImplementation(() => { });
    });
    afterEach(() => { configureSinks(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    const task = defineTask({ read: { label: 'Read' }, write: { label: 'Write' } }, async (input: { fails?: boolean }, step) => {
        await step('read', () => abortableSleep(40));
        await step('write', async () => {
            await abortableSleep(input.fails === undefined ? 40 : 5_000, input.fails ? AbortSignal.timeout(40) : getTaskControl()?.cancel.signal);
            throwIfCancelled();
            if (input.fails) throw new Error('disk full');
        });
    });
    const url = (id: string) => `https://opencouncil.gr/api/cities/chania/meetings/m1/taskStatuses/${id}?token=x`;
    const durations = (state: RunState) => Object.fromEntries(state.phases.map(p => [p.name, Date.parse(p.endedAt!) - Date.parse(p.startedAt)]));

    it.each(['succeeded', 'failed', 'was cancelled'])('holds the duration of each step when it %s', async (end) => {
        const manager = new TaskManager(1);
        const { completion } = manager.runTaskWithCallback(task, end === 'succeeded' ? {} : { fails: end === 'failed' }, url('t1'), 'summarize');
        if (end === 'was cancelled') {
            await vi.waitFor(() => expect(manager.getTaskUpdates()[0].stage).toContain('Write'), 3_000);
            manager.cancelTask('t1');
        }
        await completion;

        const { Read, Write } = durations(recorded[0]);
        for (const ms of [Read, Write]) {
            expect(ms).toBeGreaterThanOrEqual(35);
            expect(ms).toBeLessThan(3_000);
        }
    });

    it('holds how long the task waited in the queue, and zero when it did not', async () => {
        const manager = new TaskManager(1);
        const first = manager.runTaskWithCallback(task, {}, url('t1'), 'summarize');
        const second = manager.runTaskWithCallback(task, {}, url('t2'), 'summarize');
        await Promise.all([first.completion, second.completion]);

        const waits = Object.fromEntries(recorded.map(({ run }) => [run.taskId, run.queuedMs]));
        expect(waits.t1).toBe(0);
        expect(waits.t2).toBeGreaterThanOrEqual(75);
    });
});

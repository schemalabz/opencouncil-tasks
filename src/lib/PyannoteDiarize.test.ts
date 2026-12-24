import { afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { inspect } from 'node:util';
import { Router } from 'express';
import PyannoteDiarizer, { isValidMatch, PLACEHOLDER_VOICEPRINT_LABEL, PYANNOTE_ERROR_FIELD_MAX_CHARS, PyannoteHttpError, pickDiarizationTimeline, type IdentifyResponse } from './PyannoteDiarize.js';
import { CallbackServer } from './CallbackServer.js';
import { getRunState, runWithRunState } from './telemetry/context.js';
import { TaskCancelledError, newTaskControl, runWithTaskControl } from './taskControl.js';
import { Diarization } from '../types.js';

// The module reads its settings when it loads. No test reaches the address: fetch is a stub.
vi.hoisted(() => {
    process.env.PYANNOTE_DIARIZE_API_URL = 'http://pyannote.invalid';
    process.env.PYANNOTE_API_TOKEN = 'test-token';
    process.env.PYANNOTE_MAX_CONCURRENT_DIARIZATIONS = '2';
    process.env.MOCK_PYANNOTE = 'false';
});

const overlapping: Diarization = [
    { start: 0, end: 6, speaker: 'A' },
    { start: 5, end: 10, speaker: 'B' },
];
const exclusive: Diarization = [
    { start: 0, end: 5.5, speaker: 'A' },
    { start: 5.5, end: 10, speaker: 'B' },
];

describe('pickDiarizationTimeline', () => {
    it('prefers the exclusive timeline when present', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping, exclusiveDiarization: exclusive })).toBe(exclusive);
    });

    it('falls back to the overlapping timeline when exclusiveDiarization is missing', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping })).toBe(overlapping);
    });

    it('falls back to the overlapping timeline when exclusiveDiarization is empty', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping, exclusiveDiarization: [] })).toBe(overlapping);
    });
});

describe('isValidMatch', () => {
    it('accepts a match on a real voiceprint at or above the threshold', () => {
        expect(isValidMatch({ match: 'anna', confidence: { anna: 50, babis: 10 } }, 50)).toBe(true);
    });

    it('rejects a match below the threshold, and no match at all', () => {
        expect(isValidMatch({ match: 'anna', confidence: { anna: 49 } }, 50)).toBe(false);
        expect(isValidMatch({ match: null, confidence: {} }, 50)).toBe(false);
        expect(isValidMatch(undefined, 50)).toBe(false);
    });

    it('rejects a match on the placeholder voiceprint of a request without voiceprints', () => {
        expect(isValidMatch({ match: PLACEHOLDER_VOICEPRINT_LABEL, confidence: { [PLACEHOLDER_VOICEPRINT_LABEL]: 99 } }, 50)).toBe(false);
    });
});

describe('PyannoteHttpError', () => {
    it('adds the message field of a JSON answer to the status', () => {
        const error = new PyannoteHttpError(402, 'Payment Required', '{"message":"quota"}');
        expect(error.message).toBe('pyannote answered HTTP 402 Payment Required: quota');
    });

    it('adds the detail field of a JSON answer to the status', () => {
        const error = new PyannoteHttpError(404, 'Not Found', '{"detail":"Job not found"}');
        expect(error.message).toBe('pyannote answered HTTP 404 Not Found: Job not found');
    });

    it('gives the status only for a detail that is not a string', () => {
        const body = JSON.stringify({ detail: [{ msg: 'invalid', input: { url: 'https://clips.invalid/a.mp3' } }] });
        expect(new PyannoteHttpError(422, 'Unprocessable Entity', body).message).toBe('pyannote answered HTTP 422 Unprocessable Entity');
    });

    it(`gives a field of at most ${PYANNOTE_ERROR_FIELD_MAX_CHARS} characters, and nothing of a longer one`, () => {
        expect(PYANNOTE_ERROR_FIELD_MAX_CHARS).toBeLessThanOrEqual(200);
        const atBound = 'q'.repeat(PYANNOTE_ERROR_FIELD_MAX_CHARS);
        const overBound = `${'q'.repeat(PYANNOTE_ERROR_FIELD_MAX_CHARS - 20)} https://clips.invalid/a.mp3`;
        expect(overBound.length).toBeGreaterThan(PYANNOTE_ERROR_FIELD_MAX_CHARS);

        expect(new PyannoteHttpError(400, 'Bad Request', JSON.stringify({ message: atBound })).message).toContain(atBound);
        expect(new PyannoteHttpError(400, 'Bad Request', JSON.stringify({ message: overBound })).message).toBe('pyannote answered HTTP 400 Bad Request');
    });

    it('gives the status only for an answer that is not JSON, or empty', () => {
        expect(new PyannoteHttpError(502, 'Bad Gateway', '<html>https://clips.invalid/a.mp3</html>').message).toBe('pyannote answered HTTP 502 Bad Gateway');
        expect(new PyannoteHttpError(500, '', '').message).toBe('pyannote answered HTTP 500');
    });

    it('keeps no part of the body in its own properties', () => {
        const error = new PyannoteHttpError(422, 'Unprocessable Entity', JSON.stringify({ detail: 'invalid', input: { voiceprint: 'V'.repeat(2000) } }));
        expect(Object.values(error)).not.toContainEqual(expect.stringMatching(/V{20}/));
        expect(inspect(error)).not.toMatch(/V{20}/);
    });
});

describe('PyannoteDiarizer', () => {
    beforeAll(() => {
        CallbackServer.getInstance(Router(), '/callback');
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    describe('a job that does not start', () => {
        const refused = () => vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }));
        const answersNull = () => vi.fn().mockImplementation(async () => new Response('null', { status: 200 }));

        const unhandledAfterTimeout = async (fetchStub: ReturnType<typeof vi.fn>, start: (diarizer: PyannoteDiarizer) => Promise<unknown>, message: string | RegExp) => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
            vi.spyOn(console, 'log').mockImplementation(() => { });
            vi.stubGlobal('fetch', fetchStub);
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
            process.on('unhandledRejection', onUnhandled);
            try {
                await expect(start(new PyannoteDiarizer())).rejects.toThrow(message);
                // The job's callback now times out, and nothing awaits it.
                await vi.runAllTimersAsync();
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                process.off('unhandledRejection', onUnhandled);
            }
            return unhandled;
        };

        it('leaves no unhandled rejection when the callback of a voiceprint job times out', async () => {
            const unhandled = await unhandledAfterTimeout(refused(), diarizer => diarizer.generateVoiceprint('https://clips.invalid/a.mp3'),
                'Failed to start voiceprint generation: fetch failed (connect ECONNREFUSED)');
            expect(unhandled).toEqual([]);
        });

        it('leaves no unhandled rejection when the callback of an identification job times out', async () => {
            const unhandled = await unhandledAfterTimeout(refused(), diarizer => diarizer.identifySingle('https://audio.invalid/a.mp3', []),
                'Failed to start identification job: fetch failed (connect ECONNREFUSED)');
            expect(unhandled).toEqual([]);
        });

        it('leaves no unhandled rejection when pyannote answers the start of a voiceprint job with null', async () => {
            const unhandled = await unhandledAfterTimeout(answersNull(), diarizer => diarizer.generateVoiceprint('https://clips.invalid/a.mp3'),
                /reading 'jobId'/);
            expect(unhandled).toEqual([]);
        });

        it('leaves no unhandled rejection when pyannote answers the start of an identification job with null', async () => {
            const unhandled = await unhandledAfterTimeout(answersNull(), diarizer => diarizer.identifySingle('https://audio.invalid/a.mp3', []),
                /reading 'jobId'/);
            expect(unhandled).toEqual([]);
        });
    });

    describe('pyannote answers', () => {
        const clipUrl = 'https://clips.invalid/a.mp3';
        const voiceprint = 'V'.repeat(2000);
        type Route = (init: RequestInit) => Response;
        /** A fetch stub that answers each "METHOD path" with its routes in turn, the last one again and again. */
        const answering = (routes: Record<string, Route[]>) => vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
            const key = `${init.method} ${new URL(url).pathname}`;
            const queue = routes[key];
            if (!queue) throw new Error(`no route for ${key}`);
            return (queue.length > 1 ? queue.shift()! : queue[0])(init);
        });
        /** An answer that repeats the request, as a validation error does. */
        const repeatingRequest = (status: number, statusText: string): Route => init =>
            new Response(JSON.stringify({ detail: [{ msg: 'invalid', input: JSON.parse(String(init.body)) }] }), { status, statusText });

        it('rejects a start with an error that names the status, also when printed through the wrapper', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
            vi.spyOn(console, 'log').mockImplementation(() => { });
            vi.stubGlobal('fetch', answering({ 'POST /identify': [repeatingRequest(422, 'Unprocessable Entity')] }));

            const error = await new PyannoteDiarizer().identifySingle(clipUrl, [{ personId: 'anna', voiceprint }]).catch((e: unknown) => e);
            await vi.runAllTimersAsync();

            expect(error).toBeInstanceOf(Error);
            const printed = inspect(error);
            expect(printed).not.toMatch(/V{20}/);
            expect(printed).not.toContain('clips.invalid');
            expect(printed).not.toContain('/callback/');
            expect((error as Error).message).toBe('Failed to start identification job: pyannote answered HTTP 422 Unprocessable Entity');
        });

        it('gives a PyannoteHttpError with the status for a 404, and the error holds no token', async () => {
            vi.stubGlobal('fetch', answering({
                'GET /jobs/job-1': [() => new Response(JSON.stringify({ detail: 'Job not found', headers: { authorization: 'Bearer test-token' } }), { status: 404, statusText: 'Not Found' })],
            }));

            const error = await new PyannoteDiarizer().getJobStatus('job-1').catch((e: unknown) => e);

            expect(error).toBeInstanceOf(PyannoteHttpError);
            expect((error as PyannoteHttpError).status).toBe(404);
            expect((error as Error).message).toBe('pyannote answered HTTP 404 Not Found: Job not found');
            expect(inspect(error)).not.toContain('test-token');
        });

        it('gives an error that does not hold the body for a 2xx answer that is not JSON', async () => {
            vi.stubGlobal('fetch', answering({ 'GET /jobs/job-1': [() => new Response(`<html>${clipUrl} ${voiceprint}</html>`, { status: 200 })] }));

            const error = await new PyannoteDiarizer().getJobStatus('job-1').catch((e: unknown) => e);

            expect(error).toBeInstanceOf(Error);
            const printed = inspect(error);
            expect(printed).not.toMatch(/V{20}/);
            expect(printed).not.toContain('clips.invalid');
        });

        it('logs the job id and the status word of a job, and not the request or the output', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
            const lines: string[] = [];
            const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
            vi.spyOn(console, 'log').mockImplementation(capture);
            vi.spyOn(console, 'warn').mockImplementation(capture);
            vi.spyOn(console, 'error').mockImplementation(capture);
            vi.stubGlobal('fetch', answering({
                'POST /voiceprint': [init => new Response(JSON.stringify({ jobId: 'job-7', status: 'created', input: JSON.parse(String(init.body)) }), { status: 200 })],
                'GET /jobs/job-7': [
                    () => new Response(`<html><body>502 Bad Gateway for ${clipUrl}</body></html>`, { status: 502, statusText: 'Bad Gateway' }),
                    () => new Response(JSON.stringify({ jobId: 'job-7', status: 'succeeded', output: { voiceprint } }), { status: 200 }),
                ],
            }));

            const result = new PyannoteDiarizer().generateVoiceprint(clipUrl).catch((e: unknown) => e);
            await vi.advanceTimersByTimeAsync(20_000);
            await vi.advanceTimersByTimeAsync(20_000);
            await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
            const error = await result;
            lines.push(inspect(error));

            expect(lines).toContainEqual(expect.stringMatching(/job-7.*created/));
            expect(lines).toContainEqual(expect.stringMatching(/job-7.*HTTP 502 Bad Gateway/));
            expect(lines).toContainEqual(expect.stringMatching(/job-7.*succeeded/));
            expect((error as Error).message).toBe('Callback timed out');
            for (const line of lines) {
                expect(line).not.toContain('clips.invalid');
                expect(line).not.toContain('/callback/');
                expect(line).not.toMatch(/V{20}/);
            }
        });
    });

    describe('queue', () => {
        it("starts a queued request in its caller's context, not in that of the request that freed the slot", async () => {
            vi.spyOn(console, 'log').mockImplementation(() => { });
            const diarizer = new PyannoteDiarizer();
            const started: string[] = [];
            const releases: Array<() => void> = [];
            vi.spyOn(diarizer as unknown as { identifySegment: (audioUrl: string) => Promise<IdentifyResponse> }, 'identifySegment')
                .mockImplementation(async (audioUrl: string) => {
                    started.push(`${audioUrl} in ${getRunState()?.run.taskId}`);
                    await new Promise<void>(resolve => releases.push(resolve));
                    return { jobId: audioUrl, status: 'succeeded', output: { identification: [], voiceprints: [], diarization: [] } } as unknown as IdentifyResponse;
                });
            const inTask = (taskId: string, count: number) => runWithRunState(
                { run: { traceId: taskId.repeat(32), taskType: 'transcribe', taskVersion: 1, taskId, env: 'development', startedAt: '' }, phases: [], calls: [] },
                () => Promise.all(Array.from({ length: count }, (_, i) => diarizer.identifySingle(`${taskId}${i}`, []))),
            );
            const settle = () => new Promise(resolve => setTimeout(resolve, 10));

            // Task A fills both slots; task B's one request waits in the queue.
            const a = inTask('a', 2);
            const b = inTask('b', 1);
            await settle();
            expect(started).toEqual(['a0 in a', 'a1 in a']);

            releases[0]();
            await settle();
            expect(started).toContain('b0 in b');

            releases.slice(1).forEach(release => release());
            await settle();
            await Promise.all([a, b]);
        });
    });

    describe('a cancelled task', () => {
        const startedJob = () => vi.fn().mockImplementation(async () => new Response(JSON.stringify({ jobId: 'job', status: 'created' })));
        const settle = () => new Promise(resolve => setTimeout(resolve, 10));

        it('stops waiting for its callback, and frees the slot for the next request', async () => {
            vi.spyOn(console, 'log').mockImplementation(() => { });
            const fetchStub = startedJob();
            vi.stubGlobal('fetch', fetchStub);
            const diarizer = new PyannoteDiarizer();
            const cancelled = newTaskControl('a');
            const other = newTaskControl('b');

            // Task A fills both slots; task B's request waits in the queue.
            const a = runWithTaskControl(cancelled, () => diarizer.diarize([{ url: 'a0', start: 0 }, { url: 'a1', start: 1 }]));
            const b = runWithTaskControl(other, () => diarizer.diarize([{ url: 'b0', start: 0 }]));
            const aRejects = expect(a).rejects.toBeInstanceOf(TaskCancelledError);
            const bRejects = expect(b).rejects.toBeInstanceOf(TaskCancelledError);
            await settle();
            expect(fetchStub).toHaveBeenCalledTimes(2);

            cancelled.cancel.abort();
            await aRejects;
            await settle();
            expect(fetchStub).toHaveBeenCalledTimes(3);

            other.cancel.abort();
            await bRejects;
        });

        it('leaves the queue without starting a job', async () => {
            vi.spyOn(console, 'log').mockImplementation(() => { });
            const fetchStub = startedJob();
            vi.stubGlobal('fetch', fetchStub);
            const diarizer = new PyannoteDiarizer();
            const running = newTaskControl('a');
            const queued = newTaskControl('b');
            const a = runWithTaskControl(running, () => diarizer.diarize([{ url: 'a0', start: 0 }, { url: 'a1', start: 1 }]));
            const b = runWithTaskControl(queued, () => diarizer.diarize([{ url: 'b0', start: 0 }]));
            await settle();

            queued.cancel.abort();
            await expect(b).rejects.toBeInstanceOf(TaskCancelledError);
            running.cancel.abort();
            await expect(a).rejects.toBeInstanceOf(TaskCancelledError);
            await settle();
            expect(fetchStub).toHaveBeenCalledTimes(2);
        });
    });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { deliverTerminalCallback, postCallback, RETRY_DELAYS_MS } from './callbackDelivery.js';
import { saveFailedCallback, listFailedCallbacks } from './failedCallbackStore.js';

// This module reaches CallbackServer, which loads the repo .env at import.
vi.mock('dotenv', () => ({ default: { config: () => ({ parsed: {} }) } }));

const url = 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/t1?token=abc';
const payload = { status: 'success', result: { ok: true } };

/** Records the delay it was called with instead of actually waiting, so tests run instantly. */
const spySleep = () => vi.fn(async (_ms: number) => { });

describe('postCallback', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('gives the reason of a network failure, which fetch keeps in the cause', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:443') })));

        await expect(postCallback(url, payload)).resolves.toEqual({ ok: false, error: 'fetch failed (connect ECONNREFUSED 127.0.0.1:443)' });
    });
});

describe('deliverTerminalCallback', () => {
    // The implementation logs on every retry/failure path; these are expected
    // noise from the scenarios under test, not signs of a broken test.
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => { });
        vi.spyOn(console, 'warn').mockImplementation(() => { });
        vi.spyOn(console, 'error').mockImplementation(() => { });
    });

    it('is the documented exponential backoff schedule', () => {
        expect(RETRY_DELAYS_MS).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000]);
    });

    it('does not persist when the first attempt succeeds', async () => {
        const post = vi.fn(async () => ({ ok: true, status: 200 }));
        const save = vi.fn<typeof saveFailedCallback>(async () => '/tmp/x.json');

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        expect(post).toHaveBeenCalledTimes(1);
        expect(save).not.toHaveBeenCalled();
    });

    it('persists on the first retryable failure, ahead of exhausting the schedule', async () => {
        const post = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 500 })
            .mockResolvedValueOnce({ ok: false, status: 502 })
            .mockResolvedValue({ ok: true, status: 200 });
        const save = vi.fn<typeof saveFailedCallback>(async () => '/tmp/x.json');

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        expect(post).toHaveBeenCalledTimes(3);
        // Persisted once, right after the first 500 — not held back until the retries ran out.
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][0]).toMatchObject({ attempts: 1, lastStatus: 500 });
    });

    it('retries a network error, persisting after the first one', async () => {
        const post = vi.fn()
            .mockResolvedValueOnce({ ok: false, error: 'fetch failed' })
            .mockResolvedValue({ ok: true, status: 200 });
        const save = vi.fn<typeof saveFailedCallback>(async () => '/tmp/x.json');

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        expect(post).toHaveBeenCalledTimes(2);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][0]).toMatchObject({ attempts: 1, lastError: 'fetch failed' });
    });

    it('persists a 4xx immediately without retrying', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 401 }));
        const save = vi.fn<typeof saveFailedCallback>(async () => '/tmp/x.json');

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        expect(post).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][0]).toMatchObject({
            taskStatusId: 't1',
            taskType: 'transcribe',
            lastStatus: 401,
            attempts: 1,
            payload,
        });
    });

    it('persists after exhausting every retry, having waited the full literal schedule, with the final attempt count', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 500 }));
        const save = vi.fn<typeof saveFailedCallback>(async () => '/tmp/x.json');
        const sleep = spySleep();

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep, save });

        expect(post).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
        expect(sleep.mock.calls.map(call => call[0])).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000]);

        // Saved once on the first failure, then overwritten once more at exhaustion —
        // never a fresh file, and the stored state must be the final attempt count, not the first.
        expect(save).toHaveBeenCalledTimes(2);
        expect(save.mock.calls[0][0]).toMatchObject({ attempts: 1, lastStatus: 500 });
        expect(save.mock.calls[0][1]).toBeUndefined();
        expect(save.mock.calls[1][0]).toMatchObject({ attempts: RETRY_DELAYS_MS.length + 1, lastStatus: 500 });
        expect(save.mock.calls[1][1]).toBe('/tmp/x.json');
    });

    it('never throws when persistence itself fails', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 500 }));
        const save = vi.fn(async () => { throw new Error('disk full'); });

        await expect(
            deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save })
        ).resolves.toBeUndefined();
    });
});

describe('deliverTerminalCallback — disk persistence lifecycle', () => {
    let tmp: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbdelivery-'));
        process.env.DATA_DIR = tmp;
        vi.spyOn(console, 'log').mockImplementation(() => { });
        vi.spyOn(console, 'warn').mockImplementation(() => { });
        vi.spyOn(console, 'error').mockImplementation(() => { });
    });

    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
        delete process.env.DATA_DIR;
    });

    it('writes the payload to disk and removes it once a later attempt succeeds', async () => {
        const post = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 500 })
            .mockResolvedValueOnce({ ok: false, status: 500 })
            .mockResolvedValue({ ok: true, status: 200 });
        const save = vi.fn(saveFailedCallback); // real implementation, spied

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        // Only one save call for two failures — persisted once, right after the first — and
        // nothing left on disk once delivery went through.
        expect(save).toHaveBeenCalledTimes(1);
        expect(await listFailedCallbacks()).toHaveLength(0);
    });

    it('leaves exactly one file on disk, carrying the final attempt count, once retries are exhausted', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 500 }));
        const save = vi.fn(saveFailedCallback); // real implementation, spied

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        const entries = await listFailedCallbacks();
        expect(entries).toHaveLength(1);
        expect(entries[0].attempts).toBe(RETRY_DELAYS_MS.length + 1);
        expect(entries[0].lastStatus).toBe(500);
    });

    it('keeps savedAt at the first persist, so a re-run mid-retry still trips the replay guard', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 500 }));
        const save = vi.fn(saveFailedCallback); // real implementation, spied

        await deliverTerminalCallback(url, payload, 'transcribe', { post, sleep: spySleep(), save });

        // savedAt is the watermark the replay guard compares the task's updatedAt against.
        // Refreshing it on the final write would move it past a re-run that started during the
        // retry window, and the guard would allow the stale payload over the fresh result.
        const written = save.mock.calls.map(call => call[0].savedAt);
        expect(written.length).toBeGreaterThan(1);
        expect(new Set(written).size).toBe(1);
        expect((await listFailedCallbacks())[0].savedAt).toBe(written[0]);
    });
});

describe('deliverTerminalCallback — when the payload cannot be persisted', () => {
    // Persisting is the last line of defence: nothing else still holds the result.
    // If the write fails too, the only place it can still be recovered from is the
    // log on the host — which is how the highlight lost in the 2026-08-24 incident was rebuilt.
    const secretUrl = 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/t1?token=SUPERSECRET';

    let errors: string[];
    let hostLines: string[];
    const hostLog = async (line: string) => { hostLines.push(line); return { kept: true, file: '/host/logs/app.log' }; };
    beforeEach(() => {
        errors = [];
        hostLines = [];
        vi.spyOn(console, 'log').mockImplementation(() => { });
        vi.spyOn(console, 'warn').mockImplementation(() => { });
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
            errors.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
        });
    });
    afterEach(() => vi.restoreAllMocks());

    const failingSave = () => vi.fn(async () => { throw new Error('EACCES: permission denied'); });

    it('writes the payload to the host log so the result can still be recovered', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 401 }));

        await deliverTerminalCallback(secretUrl, payload, 'summarize', { post, sleep: spySleep(), save: failingSave(), hostLog });

        const kept = hostLines.join('\n');
        expect(kept).toContain('"ok":true');
        // Enough to locate the task without the URL: the same meeting id the CLI listing
        // and the filename use, plus the task status id.
        expect(kept).toContain('chania/aug24_2026');
        expect(kept).toContain('t1');
        expect(errors.join('\n')).toContain('are in /host/logs/app.log on the host');
    });

    it('includes the callback URL, token and all, in the host log only', async () => {
        // Without the token the dump is only half a recovery: the result with nowhere to
        // send it. The container's output is shipped off the host, so it never gets the line.
        const post = vi.fn(async () => ({ ok: false, status: 401 }));

        await deliverTerminalCallback(secretUrl, payload, 'summarize', { post, sleep: spySleep(), save: failingSave(), hostLog });

        expect(hostLines.join('\n')).toContain(secretUrl);
        expect(errors.join('\n')).not.toContain('SUPERSECRET');
        expect(errors.join('\n')).not.toContain('"ok":true');
    });

    it('says the result is lost when the host log is not open either', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 401 }));

        await deliverTerminalCallback(secretUrl, payload, 'summarize', { post, sleep: spySleep(), save: failingSave(), hostLog: async () => ({ kept: false, file: '/host/logs/app.log' }) });

        expect(errors.join('\n')).toContain('/host/logs/app.log cannot be written either. The result is lost');
        expect(errors.join('\n')).not.toContain('SUPERSECRET');
    });

    it('does not dump the payload when persistence succeeded', async () => {
        const post = vi.fn(async () => ({ ok: false, status: 401 }));
        const save = vi.fn(async () => '/tmp/saved.json');

        await deliverTerminalCallback(secretUrl, payload, 'summarize', { post, sleep: spySleep(), save, hostLog });

        expect(hostLines).toEqual([]);
        expect(errors.join('\n')).not.toContain('"ok":true');
    });
});

describe('deliverTerminalCallback — the default host log', () => {
    // The other tests inject hostLog. These run the real writeToHostLog, so that a change
    // that sends the recovery copy, token and all, to the output the logs service ships fails here.
    const secretUrl = 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/t1?token=SUPERSECRET';
    let restoreStdio: (() => void) | undefined;
    let restoreDir: (() => void) | undefined;
    afterEach(() => {
        restoreStdio?.();
        restoreStdio = undefined;
        restoreDir?.();
        restoreDir = undefined;
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        vi.doUnmock('node:fs');
        vi.resetModules();
    });

    /**
     * Enables the real log persistence in `dir`, captures stdout, stderr and the console,
     * and gives up a callback whose payload cannot be saved. `beforeGiveUp` gets the stream of app.log.
     */
    async function giveUpWithHostLog(dir: string, beforeGiveUp?: (stream: fs.WriteStream) => Promise<void>) {
        const out = process.stdout.write, err = process.stderr.write;
        restoreStdio = () => { process.stdout.write = out; process.stderr.write = err; };
        const written: string[] = [];
        process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
        process.stderr.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
        const consoleLines: string[] = [];
        for (const method of ['log', 'warn', 'error'] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleLines.push(args.map(String).join(' ')); });
        }
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        let stream: fs.WriteStream | undefined;
        vi.doMock('node:fs', () => ({
            ...realFs,
            createWriteStream: (...args: Parameters<typeof realFs.createWriteStream>) => (stream = realFs.createWriteStream(...args)),
        }));
        vi.stubEnv('LOG_DIR', dir);
        // A fresh module graph, so that callbackDelivery's default hostLog is the persistence enabled here.
        vi.resetModules();
        const persistence = await import('./logPersistence.js');
        persistence.enableLogPersistence();
        const delivery = await import('./callbackDelivery.js');
        if (beforeGiveUp && stream) await beforeGiveUp(stream);

        await delivery.deliverTerminalCallback(secretUrl, payload, 'summarize', {
            post: async () => ({ ok: false, status: 401 }),
            sleep: spySleep(),
            save: async () => { throw new Error('EACCES: permission denied'); },
        });
        await persistence.writeToHostLog('barrier'); // writes on one stream complete in order

        return { written, consoleLines };
    }

    const readIfThere = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

    it('keeps the recovery copy in app.log and off stdout, stderr and the console', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-host-'));

        const { written, consoleLines } = await giveUpWithHostLog(dir);

        expect(fs.readFileSync(path.join(dir, 'app.log'), 'utf8')).toContain('token=SUPERSECRET');
        expect([...written, ...consoleLines].join('\n')).not.toContain('SUPERSECRET');
        expect(consoleLines.join('\n')).toContain(`are in ${path.join(dir, 'app.log')} on the host`);
    });

    it('appends the recovery copy to app.log when its stream closed after a write error', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-host-'));

        const { written, consoleLines } = await giveUpWithHostLog(dir, async stream => {
            if (stream.pending) await new Promise<void>(resolve => stream.once('open', () => resolve()));
            stream.destroy(Object.assign(new Error('i/o error'), { code: 'EIO' }));
            await new Promise<void>(resolve => stream.once('close', () => resolve()));
        });

        const file = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
        expect(file).toContain(secretUrl);
        expect(file).toContain('"ok":true');
        expect([...written, ...consoleLines].join('\n')).not.toContain('SUPERSECRET');
        expect(consoleLines.join('\n')).toContain(`are in ${path.join(dir, 'app.log')} on the host`);
        expect(consoleLines.join('\n')).not.toContain('The result is lost');
    });

    it('says the result is lost, and prints no token, when the folder cannot be written', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-host-'));
        fs.chmodSync(dir, 0o555);
        restoreDir = () => fs.chmodSync(dir, 0o755);

        const { written, consoleLines } = await giveUpWithHostLog(dir);

        expect(consoleLines.join('\n')).toContain('The result is lost');
        expect([...written, ...consoleLines, readIfThere(path.join(dir, 'app.log'))].join('\n')).not.toContain('SUPERSECRET');
    });
});

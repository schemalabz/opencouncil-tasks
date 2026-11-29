import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// writeToHostLog keeps the last copy of an undeliverable callback. Its answer decides
// whether the operator is told "the payload is in logs/app.log" or "the result is lost",
// so it must report the write that actually happened, not that a write was queued.

type Persistence = typeof import('./logPersistence.js');

const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
let restoreStdio: (() => void) | undefined;

type Captured = { stdout: string[]; stderr: string[] };

/**
 * A fresh copy of the module, with its stream opened in `dir`, and stdout/stderr restored afterwards.
 * With `captured`, stdout and stderr go to it, underneath the module's patch, instead of to the terminal.
 */
async function loadPersistence(dir: string, captured?: Captured): Promise<Persistence> {
    const out = process.stdout.write, err = process.stderr.write;
    restoreStdio = () => { process.stdout.write = out; process.stderr.write = err; };
    if (captured) {
        process.stdout.write = ((chunk: unknown) => { captured.stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
        process.stderr.write = ((chunk: unknown) => { captured.stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    }
    vi.stubEnv('LOG_DIR', dir);
    vi.resetModules();
    const mod = await import('./logPersistence.js');
    mod.enableLogPersistence();
    return mod;
}

afterEach(() => {
    restoreStdio?.();
    restoreStdio = undefined;
    vi.unstubAllEnvs();
    vi.doUnmock('node:fs');
    vi.resetModules();
});

const tempDir = () => realFs.mkdtempSync(path.join(os.tmpdir(), 'host-log-'));

type Opened = { promise: Promise<void>; resolve: () => void };

/** Resolves once the stream of app.log is open. */
function openSignal(): Opened {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
}

/** A real stream on the file whose every write fails with ENOSPC. */
const failingStream = (opened: Opened) => (file: string, opts: Record<string, unknown>) => {
    const stream = realFs.createWriteStream(file, {
        ...opts,
        fs: {
            open: realFs.open,
            close: realFs.close,
            write: (...args: unknown[]) => {
                const callback = args.at(-1) as (error: Error) => void;
                process.nextTick(() => callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' })));
            },
        },
    } as Parameters<typeof realFs.createWriteStream>[1]);
    stream.once('open', () => opened.resolve());
    return stream;
};

describe('writeToHostLog', () => {
    it('reports success only once the record is in the file', async () => {
        const dir = tempDir();
        const { writeToHostLog } = await loadPersistence(dir);

        const result = await writeToHostLog('fixture recovery copy');

        expect(result).toEqual({ kept: true, file: path.join(dir, 'app.log') });
        expect(realFs.readFileSync(path.join(dir, 'app.log'), 'utf8')).toContain('fixture recovery copy');
    });

    it('reports failure when the file is still opening and the open fails', async () => {
        const dir = tempDir();
        // A directory where the file should be: createWriteStream accepts the path, and the open fails later.
        realFs.mkdirSync(path.join(dir, 'app.log'));
        const { writeToHostLog } = await loadPersistence(dir);

        const { kept } = await writeToHostLog('fixture recovery copy');

        expect(kept).toBe(false);
    });

    it('reports failure when the file is open and the write fails with ENOSPC', async () => {
        const dir = tempDir();
        const opened = openSignal();
        vi.doMock('node:fs', () => ({
            ...realFs,
            appendFileSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
            createWriteStream: failingStream(opened),
        }));
        const { writeToHostLog } = await loadPersistence(dir);
        await opened.promise;

        const { kept } = await writeToHostLog('fixture recovery copy');

        expect(kept).toBe(false);
        expect(realFs.statSync(path.join(dir, 'app.log')).size).toBe(0);
    });

    it('appends the line when the stream rejects the write and the file still takes it', async () => {
        const dir = tempDir();
        const opened = openSignal();
        vi.doMock('node:fs', () => ({
            ...realFs,
            createWriteStream: failingStream(opened),
        }));
        const { writeToHostLog } = await loadPersistence(dir);
        await opened.promise;

        const { kept } = await writeToHostLog('fixture recovery copy');

        expect(kept).toBe(true);
        expect(realFs.readFileSync(path.join(dir, 'app.log'), 'utf8')).toContain('fixture recovery copy');
    });

    it('appends the line when the stream closed after an error', async () => {
        const dir = tempDir();
        let stream: fs.WriteStream | undefined;
        vi.doMock('node:fs', () => ({
            ...realFs,
            createWriteStream: (...args: Parameters<typeof realFs.createWriteStream>) => (stream = realFs.createWriteStream(...args)),
        }));
        const { writeToHostLog } = await loadPersistence(dir);
        if (stream!.pending) await new Promise<void>(resolve => stream!.once('open', () => resolve()));
        stream!.destroy(Object.assign(new Error('i/o error'), { code: 'EIO' }));
        await new Promise<void>(resolve => stream!.once('close', () => resolve()));

        const result = await writeToHostLog('fixture recovery copy');

        expect(result).toEqual({ kept: true, file: path.join(dir, 'app.log') });
        expect(realFs.readFileSync(path.join(dir, 'app.log'), 'utf8')).toContain('fixture recovery copy');
    });

    it('keeps the recovery copy off stdout and stderr, which the logs service ships', async () => {
        const dir = tempDir();
        const captured: Captured = { stdout: [], stderr: [] };
        const { writeToHostLog } = await loadPersistence(dir, captured);

        expect((await writeToHostLog('fixture recovery copy token=SUPERSECRET')).kept).toBe(true);

        expect(realFs.readFileSync(path.join(dir, 'app.log'), 'utf8')).toContain('token=SUPERSECRET');
        expect([...captured.stdout, ...captured.stderr].join('')).not.toContain('SUPERSECRET');
    });

    it('reports failure when persistence was never enabled', async () => {
        vi.resetModules();
        const { writeToHostLog } = await import('./logPersistence.js');

        expect(await writeToHostLog('fixture recovery copy')).toEqual({ kept: false });
    });
});

describe('the copy of stdout in app.log', () => {
    it('writes a JSON record as text, and passes the JSON line to stdout unchanged', async () => {
        const dir = tempDir();
        const captured: Captured = { stdout: [], stderr: [] };
        const { writeToHostLog } = await loadPersistence(dir, captured);
        const record = '{"level":"info","time":"2026-11-23T22:00:00.000Z","trace_id":"0af7651916cd43dd8448eb211c80319c","msg":"hello"}\n';

        process.stdout.write(record);
        await writeToHostLog('barrier'); // writes on one stream complete in order

        const file = realFs.readFileSync(path.join(dir, 'app.log'), 'utf8');
        expect(file).toMatch(/ INFO \[0af76519\] hello\n/);
        expect(file).not.toContain('{"level"');
        expect(captured.stdout).toEqual([record]);
    });
});

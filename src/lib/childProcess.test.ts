import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { untracked } from '../tasks/defineTask.js';
import type { DownloadArgs } from '../tasks/downloadYTV.js';
import type { Task } from '../tasks/pipeline.js';
import type { SplitAudioArgs } from '../tasks/splitAudioDiarization.js';

// Real processes, stopped through a real TaskManager: only the callback delivery is a stub.

let dir: string;
let callbacks: { status: string }[];

const isAlive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
};
/** The pids that a stand-in binary wrote, one line for each start. */
const pids = (name: string): number[] => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map(Number); } catch { return []; }
};
const recordPid = (name: string) => `require('fs').appendFileSync(${JSON.stringify(path.join(dir, name))}, process.pid + '\\n');`;
const HANG = 'setInterval(() => {}, 1000);';

const writeBinary = (name: string, script: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${script}`, { mode: 0o755 });
    return file;
};

// The binaries' paths are read when a module loads, and the task control lives in module
// state: every module of a test comes from the same fresh registry.
const load = async () => ({
    ...(await import('./childProcess.js')),
    ...(await import('./TaskManager.js')),
});

const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);

/**
 * Runs a script in a process of its own with few file descriptors: an uncaught exception
 * must end that process, not the test run. `exhaust()` takes every free descriptor and
 * gives a function that frees them.
 */
const runWithFewDescriptors = (script: string) => {
    const file = path.join(dir, 'script.mts');
    fs.writeFileSync(file, `import fs from 'node:fs';
const exhaust = () => {
    const fds: number[] = [];
    try { for (;;) fds.push(fs.openSync('/dev/null', 'r')); } catch { /* none is left */ }
    return () => fds.forEach(fd => fs.closeSync(fd));
};
${script}`);
    return spawnSync('sh', ['-c', 'ulimit -n 256; exec "$0" "$@"', process.execPath, '--import', 'tsx', file], {
        cwd: path.resolve(__dirname, '../..'),
        encoding: 'utf8',
        timeout: 15_000,
    });
};

/** Runs the task, cancels it once `started` holds, and gives how long the cancel took. */
async function cancelWhen<A>(task: Task<A, unknown>, input: A, started: () => boolean): Promise<number> {
    const { TaskManager } = await load();
    const manager = new TaskManager(1);
    const { taskId, completion } = manager.runTaskWithCallback(task, input, 'http://cb', 'test');
    await vi.waitFor(() => expect(started()).toBe(true), { timeout: 10_000, interval: 20 });
    const cancelledAt = Date.now();
    expect(manager.cancelTask(taskId)).toBe('cancelling');
    await completion;
    return Date.now() - cancelledAt;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-process-'));
    fs.mkdirSync(path.join(dir, 'data'));
    callbacks = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
        callbacks.push(JSON.parse(init.body));
        return new Response('ok');
    }));
    vi.stubEnv('DATA_DIR', path.join(dir, 'data'));
    vi.stubEnv('YTDLP_AUTO_UPDATE', 'false');
    vi.resetModules();
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const name of ['pid', 'grandchild', 'update']) {
        for (const pid of pids(name)) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('runChild', () => {
    it('stops the process of a cancelled task and reports the task as cancelled', async () => {
        const { runChild } = await load();
        // Ignores SIGTERM, as a stuck process does
        const script = `process.on('SIGTERM', () => {}); ${recordPid('pid')} ${HANG}`;

        const took = await cancelWhen(() => runChild(process.execPath, ['-e', script], { env: process.env }), {}, () => pids('pid').length === 1);

        expect(took).toBeLessThan(3_000);
        expect(isAlive(pids('pid')[0])).toBe(false);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
        expect(callbacks.at(-1)).not.toHaveProperty('error');
    }, 20_000);

    it('stops the children of a killGroup process too', async () => {
        const { runChild } = await load();
        const grandchild = `${recordPid('grandchild')} ${HANG}`;
        const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' }); ${recordPid('pid')} ${HANG}`;

        await cancelWhen(() => runChild(process.execPath, ['-e', script], { env: process.env, killGroup: true }), {}, () => pids('grandchild').length === 1);

        expect(isAlive(pids('pid')[0])).toBe(false);
        await vi.waitFor(() => expect(isAlive(pids('grandchild')[0])).toBe(false));
    }, 20_000);

    it('does not start a process in a task that is already cancelled', async () => {
        const { runChild } = await load();
        const { newTaskControl, runWithTaskControl } = await import('./taskControl.js');
        const control = newTaskControl('t');
        control.cancel.abort();

        await expect(runWithTaskControl(control, () => runChild(process.execPath, ['-e', recordPid('pid')], { env: process.env })))
            .rejects.toMatchObject({ name: 'TaskCancelledError' });
        expect(pids('pid')).toEqual([]);
    });

    it('stops a process at its time limit, outside a task, with an error that is not a cancel', async () => {
        const { runChild } = await load();
        await expect(runChild(process.execPath, ['-e', HANG], { env: process.env, timeoutMs: 200 }))
            .rejects.toMatchObject({ name: 'ChildProcessError', killed: true, signal: 'SIGKILL' });
    });

    it('leaves no abort listener on the task after a process ended', async () => {
        const { runChild } = await load();
        const { newTaskControl, runWithTaskControl } = await import('./taskControl.js');
        const control = newTaskControl('t');

        await runWithTaskControl(control, () => runChild(process.execPath, ['-e', ''], { env: process.env }));

        expect(getEventListeners(control.cancel.signal, 'abort')).toEqual([]);
    });

    it('rejects with the error of spawn when no file descriptor is free, and releases the task and the time limit', () => {
        const result = runWithFewDescriptors(`
import { getEventListeners } from 'node:events';
import { runChild } from ${moduleUrl('./childProcess.ts')};
import { newTaskControl, runWithTaskControl } from ${moduleUrl('./taskControl.ts')};
const control = newTaskControl('t');
exhaust();
const error = await runWithTaskControl(control, () => runChild('ffprobe', [], { env: {}, timeoutMs: 60_000 })).catch(e => e);
const timers = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
const listeners = getEventListeners(control.cancel.signal, 'abort').length;
await new Promise(resolve => setTimeout(resolve, 50));
console.log(JSON.stringify({ message: error.message, code: error.code, timers, listeners }));`);

        expect(result.stderr).toBe('');
        expect(JSON.parse(result.stdout)).toEqual({ message: 'spawn ffprobe EMFILE', code: 'EMFILE', timers: 0, listeners: 0 });
        expect(result.status).toBe(0);
    }, 20_000);

    it('gives the output of a failure to its caller, and keeps the argv and the whole output out of a printed error', async () => {
        const { runChild } = await load();
        const script = `process.stderr.write('START' + 'x'.repeat(2000) + 'END'); process.exitCode = 3; // SECRETARG`;

        const error = await runChild(process.execPath, ['-e', script], { env: process.env }).catch(e => e);

        expect(error).toMatchObject({ code: 3, killed: false });
        expect(error.stderr).toMatch(/^START.*END$/);
        expect(inspect(error)).toContain('END');
        expect(inspect(error)).not.toMatch(/START|SECRETARG/);
    });
});

describe('the yt-dlp update check', () => {
    it('goes on when the task that started it is cancelled, and still holds back the next task, whose cancel ends its wait', async () => {
        vi.stubEnv('YTDLP_AUTO_UPDATE', 'true');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `
if (process.argv.includes('-O')) {
  ${recordPid('lookup')}
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ', duration: 60 }) + '\\n');
  process.exit(0);
}
${recordPid('update')} ${HANG}`));
        const { downloadMedia } = await import('../tasks/downloadYTV.js');

        const took = await cancelWhen((url: string) => downloadMedia(url), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', () => pids('update').length === 1);

        expect(took).toBeLessThan(500);
        expect(isAlive(pids('update')[0])).toBe(true);
        expect(pids('lookup')).toHaveLength(1);

        const { TaskManager } = await load();
        const manager = new TaskManager(1);
        const { taskId, completion } = manager.runTaskWithCallback((url: string) => downloadMedia(url), 'https://www.youtube.com/watch?v=aaaaaaaaaaa', 'http://cb', 'test');
        // Long enough for the lookup of a task that nothing holds back
        await new Promise(resolve => setTimeout(resolve, 1_000));
        const lookups = pids('lookup').length;
        manager.cancelTask(taskId);
        const ended = await Promise.race([completion.then(() => true), new Promise<false>(resolve => { setTimeout(resolve, 500, false); })]);

        expect(lookups).toBe(1);
        expect(ended).toBe(true);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
        expect(pids('update')).toHaveLength(1);
        expect(isAlive(pids('update')[0])).toBe(true);
    }, 20_000);

    it('logs why it failed without the address of the proxy', async () => {
        const proxy = 'http://user:PROXYPASS@proxy.invalid:1080';
        vi.stubEnv('YTDLP_PROXY', proxy);
        vi.stubEnv('YTDLP_AUTO_UPDATE', 'true');
        vi.stubEnv('LIVESTREAM_DOWNLOAD_MAX_WAIT_MS', '1');
        vi.stubEnv('LIVESTREAM_DOWNLOAD_POLL_MS', '1');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `
if (process.argv.includes('--update-to')) process.stderr.write('ERROR: Unable to connect to proxy ${proxy}');
process.exit(1);`));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const { downloadMedia } = await import('../tasks/downloadYTV.js');
        await downloadMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ').catch(() => {});

        const logged = warn.mock.calls.flat().join('\n');
        expect(logged).toContain('yt-dlp update check failed (code 1): ERROR: Unable to connect to proxy <proxy>');
        expect(logged).not.toMatch(/PROXYPASS|proxy\.invalid/);
    });

    it('lets the download go on when no file descriptor is free for the check', () => {
        vi.stubEnv('YTDLP_AUTO_UPDATE', 'true');
        vi.stubEnv('LIVESTREAM_DOWNLOAD_MAX_WAIT_MS', '1');
        vi.stubEnv('LIVESTREAM_DOWNLOAD_POLL_MS', '1');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `
if (process.argv.includes('-O')) {
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ', duration: 60 }) + '\\n');
  process.exit(0);
}
${recordPid('pid')} process.exit(1);`));

        const result = runWithFewDescriptors(`
import { downloadMedia } from ${moduleUrl('../tasks/downloadYTV.ts')};
let free = () => {};
console.log = message => { if (message === 'Checking for yt-dlp updates...') free = exhaust(); };
const warnings = [];
console.warn = message => { warnings.push(message); free(); free = () => {}; };
await downloadMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ').catch(() => {});
await new Promise(resolve => setTimeout(resolve, 50));
process.stdout.write(JSON.stringify(warnings));`);

        expect(result.stderr).not.toContain('EMFILE');
        expect(JSON.parse(result.stdout)[0]).toMatch(/^yt-dlp update check error: spawn .* EMFILE$/);
        expect(pids('pid').length).toBeGreaterThan(0);
        expect(result.status).toBe(0);
    }, 20_000);
});

describe('a cancel during the child processes of a transcription', () => {
    it('stops yt-dlp, starts no second attempt and leaves no partial download', async () => {
        const data = path.join(dir, 'data');
        const part = path.join(data, 'dQw4w9WgXcQ.f137.mp4.part');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `
if (process.argv.includes('-O')) {
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ', duration: 60 }) + '\\n');
  process.exit(0);
}
require('fs').writeFileSync(${JSON.stringify(part)}, 'partial');
${recordPid('pid')} ${HANG}`));
        const { downloadMedia } = await import('../tasks/downloadYTV.js');

        const took = await cancelWhen((url: string) => downloadMedia(url), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', () => pids('pid').length === 1);

        expect(took).toBeLessThan(3_000);
        expect(pids('pid')).toHaveLength(1);
        expect(isAlive(pids('pid')[0])).toBe(false);
        expect(fs.readdirSync(data)).toEqual([]);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
        expect(callbacks.at(-1)).not.toHaveProperty('mediaFailure');
    }, 20_000);

    it('wakes the wait between two download attempts', async () => {
        vi.stubEnv('LIVESTREAM_DOWNLOAD_POLL_MS', '60000');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `
if (process.argv.includes('-O')) {
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ', duration: 60 }) + '\\n');
  process.exit(0);
}
${recordPid('pid')} process.exit(1);`));
        const { downloadMedia } = await import('../tasks/downloadYTV.js');

        const steps: string[] = [];
        const download = (url: string) => downloadMedia(url, (key, work) => { steps.push(key); return work(() => { }); });
        const took = await cancelWhen(download, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', () => steps.includes('wait'));

        expect(took).toBeLessThan(3_000);
        expect(pids('pid')).toHaveLength(1);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
    }, 20_000);

    it.each([
        // The rewrite has a fallback pass for a failed timestamp rebuild: a cancel must not start it.
        ['the loudness measurement', true],
        ['the rewrite', false],
    ])('stops ffmpeg in %s, runs no further pass and removes the task-local files', async (_name, normalizeLoudness) => {
        const data = path.join(dir, 'data');
        fs.writeFileSync(path.join(data, 'dQw4w9WgXcQ.mp4'), 'cached video');
        vi.stubEnv('YTDLP_BIN_PATH', writeBinary('yt-dlp', `process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ' }) + '\\n');`));
        // An edit list that shifts the first frame by 2 s, so that the rewrite runs
        vi.stubEnv('FFPROBE_PATH', writeBinary('ffprobe', `console.log('start_time=' + (process.argv.includes('-ignore_editlist') ? 2 : 0) + '\\navg_frame_rate=25/1');`));
        vi.stubEnv('FFMPEG_BIN_PATH', writeBinary('ffmpeg', `
const output = process.argv.at(-1);
if (output !== '-') require('fs').writeFileSync(output, 'partial');
${recordPid('pid')} ${HANG}`));
        const { downloadYTV } = await import('../tasks/downloadYTV.js');

        const took = await cancelWhen((args: DownloadArgs) => downloadYTV(args, untracked), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', normalizeLoudness }, () => pids('pid').length === 1);

        expect(took).toBeLessThan(3_000);
        expect(pids('pid')).toHaveLength(1);
        expect(isAlive(pids('pid')[0])).toBe(false);
        expect(fs.readdirSync(path.join(data, 'work'))).toEqual([]);
        // The complete download is a valid cache entry for the next request
        expect(fs.existsSync(path.join(data, 'dQw4w9WgXcQ.mp4'))).toBe(true);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
    }, 20_000);

    it('does not retry the split of a segment', async () => {
        vi.stubEnv('FFMPEG_BIN_PATH', writeBinary('ffmpeg', `${recordPid('pid')} ${HANG}`));
        const { splitAudioDiarization } = await import('../tasks/splitAudioDiarization.js');
        const diarization = [{ start: 0, end: 50, speaker: 'A' }, { start: 60, end: 100, speaker: 'B' }];

        const took = await cancelWhen((args: SplitAudioArgs) => splitAudioDiarization(args), { file: path.join(dir, 'audio.mp3'), diarization, maxDuration: 70 }, () => pids('pid').length === 1);

        // The first retry waits for 2 s
        expect(took).toBeLessThan(1_500);
        expect(pids('pid')).toHaveLength(1);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
    }, 20_000);

    it('removes the output and the filter script of a media cut', async () => {
        vi.stubEnv('FFMPEG_BIN_PATH', writeBinary('ffmpeg', `require('fs').writeFileSync(process.argv.at(-1), 'partial'); ${recordPid('pid')} ${HANG}`));
        const { getFileParts } = await import('../tasks/utils/mediaOperations.js');

        await cancelWhen(() => getFileParts(path.join(dir, 'in.mp3'), [{ startTimestamp: 0, endTimestamp: 5 }], 'audio'), {}, () => pids('pid').length === 1);

        expect(isAlive(pids('pid')[0])).toBe(false);
        expect(fs.readdirSync(path.join(dir, 'data'))).toEqual([]);
        expect(callbacks.at(-1)).toMatchObject({ status: 'cancelled' });
    }, 20_000);
});

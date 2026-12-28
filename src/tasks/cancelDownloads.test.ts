import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Task } from './pipeline.js';

/** A media host. It sends the start of each file, and the rest when the test says so. */
let host: http.Server;
let origin: string;
let gets: Array<{ url: string; res: http.ServerResponse; finish: () => void }>;
let holdHead: boolean;
let heads: number;
let dir: string;

beforeEach(async () => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-downloads-'));
    [gets, heads, holdHead] = [[], 0, false];
    host = http.createServer((req, res) => {
        const headers = { 'content-type': 'video/mp4', 'content-length': '8' };
        if (req.method === 'HEAD') {
            heads++;
            if (!holdHead) res.writeHead(200, headers).end();
            return;
        }
        res.writeHead(200, headers).write('half');
        gets.push({ url: req.url!, res, finish: () => res.end('rest') });
    });
    await new Promise<void>(resolve => host.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('YTDLP_AUTO_UPDATE', 'false');
    for (const name of ['YTDLP_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY']) vi.stubEnv(name, '');
    // A yt-dlp that cannot read the link, so the link is taken as a plain file
    const ytdlp = path.join(dir, 'yt-dlp');
    fs.writeFileSync(ytdlp, `#!${process.execPath}\nprocess.stderr.write('ERROR: network blip'); process.exit(1);`, { mode: 0o755 });
    vi.stubEnv('YTDLP_BIN_PATH', ytdlp);
    vi.stubEnv('FFPROBE_PATH', '/bin/false');
    vi.spyOn(console, 'log').mockImplementation(() => { });
    vi.spyOn(console, 'warn').mockImplementation(() => { });
});

afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections(); });
    fs.rmSync(dir, { recursive: true, force: true });
});

const media = () => fs.readdirSync(dir).filter(name => name !== 'yt-dlp');
/** The modules read the environment when they load, and must share one task control. */
const load = async () => ({
    ...(await import('../lib/cancelFixtures.js')),
    ...(await import('../lib/documentConversion.js')),
    ...(await import('./utils/mediaOperations.js')),
    ...(await import('./downloadYTV.js')),
});

describe('a cancel during a download over HTTP', () => {
    it('ends the download of an input file at once, and leaves no partial file', async () => {
        const { downloadFile, fetchFrom, startTask } = await load();
        const url = `${origin}/meeting.mp3`;
        const task = startTask((async (input: string) => downloadFile(input)) as Task<string, string>, url, fetchFrom(url));
        await vi.waitFor(() => expect(media().some(name => name.includes('.part'))).toBe(true));

        expect(await task.cancel()).toMatchObject({ status: 'cancelled' });
        expect(media()).toEqual([]);
        await vi.waitFor(() => expect(gets[0].res.destroyed).toBe(true));
    });

    it('ends the download of a plain source file at once, and leaves no partial file', async () => {
        const { downloadMedia, startTask } = await load();
        const task = startTask(downloadMedia, `${origin}/meeting.mp4`);
        await vi.waitFor(() => expect(gets).toHaveLength(1), 5_000);

        const callback = await task.cancel();
        expect(callback).toMatchObject({ status: 'cancelled' });
        expect(callback).not.toHaveProperty('error');
        expect(media()).toEqual([]);
        expect(gets).toHaveLength(1);
    });

    it('ends the check of the link at once', async () => {
        holdHead = true;
        const { downloadMedia, startTask } = await load();
        const task = startTask(downloadMedia, `${origin}/meeting.mp4`);
        await vi.waitFor(() => expect(heads).toBe(1), 5_000);
        expect(await task.cancel()).toMatchObject({ status: 'cancelled' });
    });

    it('ends the download of a document at once', async () => {
        const { downloadBounded, fetchFrom, startTask } = await load();
        const url = `${origin}/agenda.pdf`;
        const task = startTask((async (input: string) => (await downloadBounded(input, 1024)).length) as Task<string, number>, url, fetchFrom(url));
        await vi.waitFor(() => expect(gets).toHaveLength(1));
        expect(await task.cancel()).toMatchObject({ status: 'cancelled' });
    });
});

describe('two tasks that download the same video', () => {
    it('lets a cancelled task leave the line, and neither stops the open download nor lets the next task pass it', async () => {
        const { downloadMedia, startTask } = await load();
        const url = `${origin}/meeting.mp4`;
        const first = startTask(downloadMedia, url);
        await vi.waitFor(() => expect(gets).toHaveLength(1), 5_000);
        const second = startTask(downloadMedia, url);
        const third = startTask(downloadMedia, url);
        // Both have read the link when the host has seen three checks; then they wait in line
        await vi.waitFor(() => expect(heads).toBeGreaterThanOrEqual(3), 5_000);
        await new Promise(resolve => setTimeout(resolve, 200));

        expect(await second.cancel()).toMatchObject({ status: 'cancelled' });
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(gets).toHaveLength(1);
        expect(gets[0].res.destroyed).toBe(false);

        gets[0].finish();
        await Promise.all([first.completion, third.completion]);
        expect(first.lastCallback()).toMatchObject({ status: 'success' });
        expect(third.lastCallback()).toMatchObject({ status: 'success' });
    }, 20_000);
});

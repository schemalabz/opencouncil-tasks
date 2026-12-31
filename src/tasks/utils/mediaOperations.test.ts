import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { untracked } from '../defineTask.js';
import type { MediaCutRunStep } from './mediaOperations.js';
import {
  normalizeUtteranceTimestamps,
  getPresetConfig,
  generateSocialFilter,
  generateBlurredMarginFilter,
  generateSolidMarginFilter,
  assertFiniteNumber,
  assertHexColor,
  assertSocialOptions,
  planMediaRead,
} from './mediaOperations.js';

describe('planMediaRead', () => {
  it('bounds decoding to requested material and preserves segment order and durations', () => {
    expect(planMediaRead([
      { startTimestamp: 100, endTimestamp: 102 },
      { startTimestamp: 90, endTimestamp: 93 },
    ])).toEqual({ start: 89, duration: 13, segments: [
      { startTimestamp: 11, endTimestamp: 13 },
      { startTimestamp: 1, endTimestamp: 4 },
    ] });
  });
  it.each([[], [{ startTimestamp: -1, endTimestamp: 2 }],
    [{ startTimestamp: 5, endTimestamp: 4 }],
    [{ startTimestamp: 0, endTimestamp: Infinity }]].map(segments => ({ segments })))('rejects invalid cuts $segments', ({ segments }) => {
    expect(() => planMediaRead(segments)).toThrow();
  });
});

describe('normalizeUtteranceTimestamps', () => {
  it('produces sequential timeline from non-sequential sources', () => {
    const utterances = [
      { text: 'a', startTimestamp: 100, endTimestamp: 105 },
      { text: 'b', startTimestamp: 200, endTimestamp: 203 },
      { text: 'c', startTimestamp: 300, endTimestamp: 310 },
    ];
    const result = normalizeUtteranceTimestamps(utterances);

    expect(result[0].normalizedStart).toBe(0);
    expect(result[0].normalizedEnd).toBe(5);
    expect(result[1].normalizedStart).toBe(5);
    expect(result[1].normalizedEnd).toBe(8);
    expect(result[2].normalizedStart).toBe(8);
    expect(result[2].normalizedEnd).toBe(18);
  });

  it('preserves original timestamps', () => {
    const utterances = [{ text: 'x', startTimestamp: 50, endTimestamp: 60 }];
    const result = normalizeUtteranceTimestamps(utterances);
    expect(result[0].originalStart).toBe(50);
    expect(result[0].originalEnd).toBe(60);
  });

  it('returns empty array for empty input', () => {
    expect(normalizeUtteranceTimestamps([])).toEqual([]);
  });
});

describe('getPresetConfig', () => {
  it('returns input dimensions for default aspect', () => {
    expect(getPresetConfig('1280x720', 'default').dimensions).toEqual({ width: 1280, height: 720 });
  });

  it('falls back to first preset for unknown resolution', () => {
    expect(getPresetConfig('9999x9999', 'default').dimensions).toEqual({ width: 1280, height: 720 });
  });

  it('swaps to the portrait canvas for social-9x16', () => {
    expect(getPresetConfig('1280x720', 'social-9x16').dimensions).toEqual({ width: 720, height: 1280 });
  });

  it('produces a 1080x1920 portrait canvas from a 1080p source', () => {
    expect(getPresetConfig('1920x1080', 'social-9x16').dimensions).toEqual({ width: 1080, height: 1920 });
  });

  it('caps social output at 1080p for larger-than-1080p sources', () => {
    expect(getPresetConfig('3840x2160', 'social-9x16').dimensions).toEqual({ width: 1080, height: 1920 });
  });

  it('borrows a social-capable preset for default-only resolutions (no throw)', () => {
    expect(getPresetConfig('640x360', 'social-9x16').dimensions).toEqual({ width: 720, height: 1280 });
  });
});

describe('generateSocialFilter', () => {
  it('generates blur filter chain', () => {
    const filter = generateSocialFilter(
      { marginType: 'blur', backgroundColor: '#000000', zoomFactor: 1.0 },
      1280, 720,
    );
    expect(filter).toContain('split=2[bg][video]');
    expect(filter).toContain('gblur');
    expect(filter).toContain('overlay');
    expect(filter).toContain('setdar=9/16');
  });

  it('generates solid margin filter chain', () => {
    const filter = generateSocialFilter(
      { marginType: 'solid', backgroundColor: '#ff0000', zoomFactor: 0.8 },
      1280, 720,
    );
    expect(filter).toContain('pad=');
    expect(filter).toContain('0xff0000');
    expect(filter).toContain('setdar=9/16');
  });

  // The social options arrive in the request body. Anything that is not a
  // plain color or a plain number must never reach the filter graph.
  it.each([
    'black',
    '#fff',
    "0x000000:x=1,drawtext=textfile=/proc/self/environ",
    "#000000'",
    '#000000;movie=/etc/passwd',
    '',
  ])('rejects backgroundColor %j', (backgroundColor) => {
    expect(() => generateSocialFilter(
      { marginType: 'solid', backgroundColor, zoomFactor: 0.8 },
      1280, 720,
    )).toThrow('backgroundColor must be a 6-digit hex color');
  });

  it('rejects a zoomFactor that is not a finite number in range', () => {
    const bad = (zoomFactor: unknown) => () => generateSocialFilter(
      { marginType: 'blur', backgroundColor: '#000000', zoomFactor: zoomFactor as number },
      1280, 720,
    );
    expect(bad('0.8,drawtext=text=x')).toThrow('zoomFactor must be a finite number');
    expect(bad(Number.NaN)).toThrow('zoomFactor must be a finite number');
    expect(bad(0.5)).toThrow('zoomFactor must be between 0.6 and 1.0');
    expect(bad(1.5)).toThrow('zoomFactor must be between 0.6 and 1.0');
  });

  it('rejects an unknown marginType', () => {
    expect(() => generateSocialFilter(
      { marginType: 'gradient' as 'blur', backgroundColor: '#000000', zoomFactor: 1.0 },
      1280, 720,
    )).toThrow("marginType must be 'blur' or 'solid'");
  });
});

describe('assertSocialOptions', () => {
  it('accepts a partial request with only valid fields', () => {
    expect(() => assertSocialOptions({})).not.toThrow();
    expect(() => assertSocialOptions({ marginType: 'blur', zoomFactor: 1.0 })).not.toThrow();
    expect(() => assertSocialOptions({ backgroundColor: '#112233' })).not.toThrow();
  });

  it('rejects a bad field whichever other fields are present', () => {
    expect(() => assertSocialOptions({ backgroundColor: 'black' })).toThrow('backgroundColor must be a 6-digit hex color');
    expect(() => assertSocialOptions({ zoomFactor: 2 })).toThrow('zoomFactor must be between 0.6 and 1.0');
    expect(() => assertSocialOptions({ marginType: 'solid', backgroundColor: '#000000;x' })).toThrow('backgroundColor');
  });
});

describe('assertFiniteNumber / assertHexColor', () => {
  it('returns the value when it is valid', () => {
    expect(assertFiniteNumber(12.5, 'x')).toBe(12.5);
    expect(assertHexColor('#A1b2C3', 'c')).toBe('#A1b2C3');
    expect(assertHexColor('a1b2c3', 'c')).toBe('a1b2c3');
  });

  it('rejects numeric strings and non-finite numbers', () => {
    expect(() => assertFiniteNumber('12', 'x')).toThrow('x must be a finite number');
    expect(() => assertFiniteNumber(Infinity, 'x')).toThrow('x must be a finite number');
    expect(() => assertFiniteNumber(null, 'x')).toThrow('x must be a finite number');
  });
});

describe('generateBlurredMarginFilter', () => {
  it('produces filter with split, blur, scale, and overlay', () => {
    const filter = generateBlurredMarginFilter(0.9, 1280, 720);
    expect(filter).toContain('split=2[bg][video]');
    expect(filter).toContain('gblur=sigma=20');
    expect(filter).toContain('0.9');
    expect(filter).toContain('overlay=(W-w)/2:(H-h)/2');
  });
});

describe('generateSolidMarginFilter', () => {
  it('produces filter with scale, pad, and format', () => {
    const filter = generateSolidMarginFilter(1.0, '#00ff00', 1280, 720);
    expect(filter).toContain('scale=');
    expect(filter).toContain('pad=');
    expect(filter).toContain('0x00ff00');
    expect(filter).toContain('format=yuv420p');
  });
});

describe('downloadFile', () => {
  let tmpDir: string;
  let downloadFile: (url: string) => Promise<string>;
  let downloadCachePath: (url: string) => string;
  const CLIP_URL = 'https://example.com/clip.mp4';

  const bodyOf = (content: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(content));
        controller.close();
      },
    });

  const respondWith = (
    content: string,
    { status = 200, contentLength }: { status?: number; contentLength?: string | null } = {},
  ) => {
    const declared = contentLength === undefined ? String(Buffer.byteLength(content)) : contentLength;
    const headers = new Headers();
    if (declared !== null) headers.set('content-length', declared);
    return vi.fn(async (_url: string, init?: { method?: string }) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: 'test',
      headers,
      body: init?.method === 'HEAD' ? null : bodyOf(content),
    }));
  };

  /**
   * An origin that answers HEAD, ranged GET and full GET independently, so the size-probe
   * fallbacks can be driven one at a time.
   */
  // Stands in for a gzipped Content-Length: smaller than the decoded body, so trusting it
  // would produce a size mismatch on every call
  const COMPRESSED_LENGTH = 4;

  const mockOrigin = (
    content: string,
    { head = 'ok', range = 'ok' }: {
      head?: 'ok' | 'no-length' | 'reject';
      range?: 'ok' | 'ignored' | 'ignored-gzip' | 'reject';
    } = {},
  ) => {
    const total = Buffer.byteLength(content);
    return vi.fn(async (_url: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
      if (init.method === 'HEAD') {
        if (head === 'reject') {
          return { ok: false, status: 405, statusText: 'Method Not Allowed', headers: new Headers(), body: null };
        }
        const headers = new Headers();
        if (head === 'ok') headers.set('content-length', String(total));
        return { ok: true, status: 200, statusText: 'OK', headers, body: null };
      }
      if (init.headers?.Range !== undefined) {
        if (range === 'reject') {
          return { ok: false, status: 416, statusText: 'Range Not Satisfiable', headers: new Headers(), body: null };
        }
        if (range === 'ignored' || range === 'ignored-gzip') {
          // Origin ignores Range and offers the whole file — must not be read for its size
          const headers = new Headers();
          if (range === 'ignored-gzip') {
            // A compressed body declares the compressed length, which is not the size the
            // file takes on disk once undici has decoded it
            headers.set('content-encoding', 'gzip');
            headers.set('content-length', String(COMPRESSED_LENGTH));
          } else {
            headers.set('content-length', String(total));
          }
          return { ok: true, status: 200, statusText: 'OK', headers, body: trackedBody(content) };
        }
        const headers = new Headers({ 'content-range': `bytes 0-0/${total}` });
        return { ok: true, status: 206, statusText: 'Partial Content', headers, body: bodyOf(content.slice(0, 1)) };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-length': String(total) }),
        body: bodyOf(content),
      };
    });
  };

  // Records whether a response body was cancelled rather than drained, so tests can pin
  // down that a size probe never streams the whole file
  let bodyCancelled = false;
  const trackedBody = (content: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(content));
        controller.close();
      },
      cancel() {
        bodyCancelled = true;
      },
    });

  const partFiles = async () => (await fsp.readdir(tmpDir)).filter(f => f.includes('.part-'));

  beforeEach(async () => {
    bodyCancelled = false;
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mediaops-download-'));
    process.env.DATA_DIR = tmpDir;
    vi.resetModules();
    ({ downloadFile, downloadCachePath } = await import('./mediaOperations.js'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.DATA_DIR;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // The cache name is a digest of the URL, never the URL's own file name: that
  // name is caller-chosen, and it would let one request overwrite another
  // request's media or the caption config in the data dir.
  it('names the cache file by the whole URL, inside the data dir', () => {
    const a = downloadCachePath('https://a.example/meeting.mp4');
    const b = downloadCachePath('https://b.example/meeting.mp4');
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(tmpDir);
    expect(path.basename(a)).toMatch(/^[0-9a-f]{32}\.mp4$/);
    expect(path.basename(downloadCachePath('https://a.example/captions.json?x=1'))).toMatch(/^[0-9a-f]{32}\.json$/);
    expect(path.basename(downloadCachePath('https://a.example/..'))).toMatch(/^[0-9a-f]{32}$/);
    expect(path.basename(downloadCachePath('https://a.example/x.not-an-ext'))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses a source that is not an http(s) URL', async () => {
    await expect(downloadFile('file:///etc/passwd')).rejects.toThrow(/^url must use http or https/);
    await expect(downloadFile('/data/other.mp4')).rejects.toThrow(/^url is not a valid URL/);
  });

  it('writes the body to the final path and leaves no .part file', async () => {
    vi.stubGlobal('fetch', respondWith('video-bytes'));

    const result = await downloadFile('https://example.com/clip.mp4');

    expect(result).toBe(downloadCachePath(CLIP_URL));
    expect(await fsp.readFile(result, 'utf8')).toBe('video-bytes');
    expect(await partFiles()).toEqual([]);
  });

  it('reuses a cached file whose size matches the origin', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'video-bytes');
    const fetchMock = respondWith('video-bytes');
    vi.stubGlobal('fetch', fetchMock);

    expect(await downloadFile('https://example.com/clip.mp4')).toBe(cached);
    // Only the HEAD size check should have gone out, no re-download
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toEqual({ method: 'HEAD' });
  });

  it('re-downloads a truncated cached file instead of trusting it', async () => {
    // Regression: an OOM-killed download left a 170 MiB stub of a 2.6 GB video that every
    // later highlight reused, so ffmpeg failed with "moov atom not found" forever.
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'trunc');
    vi.stubGlobal('fetch', respondWith('the-complete-video-bytes'));

    const result = await downloadFile('https://example.com/clip.mp4');

    expect(await fsp.readFile(result, 'utf8')).toBe('the-complete-video-bytes');
    expect(await partFiles()).toEqual([]);
  });

  it('keeps the cached file when the origin reports no size', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'whatever');
    vi.stubGlobal('fetch', respondWith('whatever', { contentLength: null }));

    expect(await downloadFile('https://example.com/clip.mp4')).toBe(cached);
    expect(await fsp.readFile(cached, 'utf8')).toBe('whatever');
  });

  it('downloads normally when Content-Length is blank rather than reading it as 0', async () => {
    // Number('') is 0, so a blank header must not be treated as a declared length of zero
    vi.stubGlobal('fetch', respondWith('video-bytes', { contentLength: '' }));

    const result = await downloadFile('https://example.com/clip.mp4');

    expect(await fsp.readFile(result, 'utf8')).toBe('video-bytes');
    expect(await partFiles()).toEqual([]);
  });

  it('keeps a cached file when Content-Length is blank', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'video-bytes');
    const fetchMock = respondWith('video-bytes', { contentLength: '   ' });
    vi.stubGlobal('fetch', fetchMock);

    expect(await downloadFile('https://example.com/clip.mp4')).toBe(cached);
    // A blank length is unknown rather than 0, so the range probe is tried before giving up
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws and writes nothing when the response is an error', async () => {
    vi.stubGlobal('fetch', respondWith('<html>not found</html>', { status: 404 }));

    await expect(downloadFile('https://example.com/clip.mp4')).rejects.toThrow(/Failed to download/);
    expect(await fsp.readdir(tmpDir)).toEqual([]);
  });

  it('throws and writes nothing when the body is shorter than Content-Length', async () => {
    vi.stubGlobal('fetch', respondWith('short', { contentLength: '99999' }));

    await expect(downloadFile('https://example.com/clip.mp4')).rejects.toThrow(/incomplete download/);
    expect(await fsp.readdir(tmpDir)).toEqual([]);
  });
  it('falls back to a ranged GET for the size when HEAD is rejected', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'trunc');
    vi.stubGlobal('fetch', mockOrigin('the-complete-video-bytes', { head: 'reject' }));

    const result = await downloadFile('https://example.com/clip.mp4');

    // Without the range probe the truncated cache would have been trusted forever
    expect(await fsp.readFile(result, 'utf8')).toBe('the-complete-video-bytes');
    expect(await partFiles()).toEqual([]);
  });

  it('falls back to a ranged GET when HEAD omits Content-Length', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'trunc');
    vi.stubGlobal('fetch', mockOrigin('the-complete-video-bytes', { head: 'no-length' }));

    expect(await fsp.readFile(await downloadFile('https://example.com/clip.mp4'), 'utf8')).toBe(
      'the-complete-video-bytes',
    );
  });

  it('keeps the cached file when neither HEAD nor the ranged GET reports a size', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'trunc');
    vi.stubGlobal('fetch', mockOrigin('the-complete-video-bytes', { head: 'reject', range: 'reject' }));

    // Nothing to validate against, so re-downloading every multi-GB source on every call
    // would cost far more than trusting what is on disk
    expect(await downloadFile('https://example.com/clip.mp4')).toBe(cached);
    expect(await fsp.readFile(cached, 'utf8')).toBe('trunc');
  });

  it('uses the length from a 200 when the origin ignores the range, without reading the body', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'trunc');
    vi.stubGlobal('fetch', mockOrigin('the-complete-video-bytes', { head: 'reject', range: 'ignored' }));

    const result = await downloadFile('https://example.com/clip.mp4');

    // The size was there in the headers, so the truncated cache still gets caught
    expect(await fsp.readFile(result, 'utf8')).toBe('the-complete-video-bytes');
    // ...and the probe dropped the full body instead of streaming it to learn that size
    expect(bodyCancelled).toBe(true);
  });

  it('ignores a content-encoded length from the range probe', async () => {
    const cached = downloadCachePath(CLIP_URL);
    await fsp.writeFile(cached, 'video-bytes');
    const fetchMock = mockOrigin('video-bytes', { head: 'reject', range: 'ignored-gzip' });
    vi.stubGlobal('fetch', fetchMock);

    expect(await downloadFile('https://example.com/clip.mp4')).toBe(cached);
    expect(await fsp.readFile(cached, 'utf8')).toBe('video-bytes');
    // Content-Length describes the compressed bytes. Trusting it would read this intact
    // cache as a size mismatch and pull the whole source again — on every single call —
    // so the tell is that no third request went out to re-download it.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('with stand-in ffmpeg and ffprobe binaries', () => {
  let dir: string;
  let dataDir: string;

  const writeBinary = async (name: string, script: string) => {
    const file = path.join(dir, name);
    await fsp.writeFile(file, `#!${process.execPath}\n${script}`, { mode: 0o755 });
    return file;
  };

  beforeEach(async () => {
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => { });
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mediaops-binaries-'));
    dataDir = path.join(dir, 'data');
    await fsp.mkdir(dataDir);
    vi.stubEnv('DATA_DIR', dataDir);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  describe('splitAndUploadMedia', () => {
    const MEDIA_URL = 'https://media.invalid/meeting.mp3';
    let storage: http.Server;
    let putStatus: number;
    let cached: string;

    const load = async () => ({
      ...(await import('./mediaOperations.js')),
      ...(await import('../../lib/cancelFixtures.js')),
    });
    const split = async (step: MediaCutRunStep = untracked) => {
      const { splitAndUploadMedia } = await load();
      return splitAndUploadMedia(MEDIA_URL, 'audio', [{ startTimestamp: 1, endTimestamp: 4 }], 'voiceprints/c/p', step);
    };

    beforeEach(async () => {
      putStatus = 200;
      storage = http.createServer((req, res) => {
        req.resume().on('end', () => {
          res.writeHead(req.method === 'HEAD' ? 404 : putStatus, { ETag: '"0"' }).end();
        });
      });
      await new Promise<void>(resolve => storage.listen(0, '127.0.0.1', resolve));
      vi.stubEnv('DO_SPACES_ENDPOINT', `http://127.0.0.1:${(storage.address() as AddressInfo).port}`);
      vi.stubEnv('DO_SPACES_BUCKET', 'STUB_BUCKET');
      vi.stubEnv('DO_SPACES_KEY', 'k');
      vi.stubEnv('DO_SPACES_SECRET', 's');
      vi.stubEnv('FFMPEG_BIN_PATH', await writeBinary('ffmpeg', `require('fs').writeFileSync(process.argv.at(-1), 'clip');`));
      vi.stubGlobal('fetch', async () => new Response(null, { status: 405 }));
      cached = (await load()).downloadCachePath(MEDIA_URL);
      await fsp.writeFile(cached, 'source');
    });

    afterEach(async () => {
      await new Promise<void>(resolve => {
        storage.close(() => resolve());
        storage.closeAllConnections();
      });
    });

    it('leaves only the cached input when it is cancelled at the upload', async () => {
      const { startTask } = await load();
      let ended: Promise<any> | undefined;
      let filesAtUpload: string[] = [];
      const task = startTask((_input: object) => split((key, work) => {
        if (key === 'upload' && !ended) {
          filesAtUpload = fs.readdirSync(dataDir);
          ended = task.cancel(5_000);
        }
        return work(() => { });
      }), {}, async () => new Response(null, { status: 405 }));
      await task.completion;

      expect(await ended).toMatchObject({ status: 'cancelled' });
      expect(filesAtUpload).toHaveLength(2);
      expect(fs.readdirSync(dataDir)).toEqual([path.basename(cached)]);
    });

    it('leaves only the cached input when the upload fails', async () => {
      putStatus = 403;
      await expect(split()).rejects.toMatchObject({ statusCode: 403 });
      expect(fs.readdirSync(dataDir)).toEqual([path.basename(cached)]);
    });

    it('leaves no partial clip when ffmpeg fails, and keeps the filter script for debugging', async () => {
      vi.stubEnv('FFMPEG_BIN_PATH', await writeBinary('ffmpeg', `require('fs').writeFileSync(process.argv.at(-1), 'half a clip'); process.exit(1);`));
      await expect(split()).rejects.toMatchObject({ name: 'ChildProcessError', code: 1 });
      expect(fs.readdirSync(dataDir).filter(file => file !== path.basename(cached))).toEqual([expect.stringMatching(/-filter\.txt$/)]);
    });

    it('leaves only the cached input after the upload', async () => {
      await expect(split()).resolves.toMatchObject({ duration: 3 });
      expect(fs.readdirSync(dataDir)).toEqual([path.basename(cached)]);
    });

    it('reports the failure of the upload when the clip cannot be removed', async () => {
      putStatus = 403;
      const refuse = () => { throw new Error('EACCES'); };
      await expect(split((key, work) => {
        if (key === 'upload') {
          vi.spyOn(fs, 'unlinkSync').mockImplementation(refuse);
          vi.spyOn(fs, 'rmSync').mockImplementation(refuse);
        }
        return work(() => { });
      })).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  it.each(['getMediaDurationSeconds', 'getVideoResolution'] as const)('%s names the reason of ffprobe for a missing file', async (name) => {
    // As the real one does: `-v quiet` empties stderr, for an error too
    vi.stubEnv('FFPROBE_PATH', await writeBinary('ffprobe', `
const args = process.argv;
if (args[args.indexOf('-v') + 1] !== 'quiet') console.error(args.at(-1) + ': No such file or directory');
process.exitCode = 1;`));
    const operations = await import('./mediaOperations.js');

    await expect(operations[name](path.join(dir, 'missing.mp4'))).rejects.toThrow(/missing\.mp4: No such file or directory/);
  });
});

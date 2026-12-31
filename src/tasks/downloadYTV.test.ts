import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { helpers } from 'ytdlp-nodejs';
import {
  offlineSource, formatBytes, parseLoudnormStats, needsLoudnormCorrection, isSilentAudio,
  downloadUntilComplete, isCachedMediaFor, parseVideoStartShift, buildRewriteArgs,
  parseFrameSeconds, isVideoStartShifted,
  type CompleteDownloadDeps, type CompleteDownloadConfig, type MediaRunStep, type RawVideo,
} from './downloadYTV.js';
import { isPermanentMediaError } from './utils/mediaSource.js';

describe('offlineSource', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?t=42'],
    ['https://www.youtube.com/embed/dQw4w9WgXcQ'],
    ['https://www.youtube.com/live/dQw4w9WgXcQ?si=abc'],
    ['https://m.youtube.com/watch?v=dQw4w9WgXcQ'],
  ])('keys the YouTube URL %s by its video id', (url) => {
    expect(offlineSource(url)).toMatchObject({ kind: 'yt-dlp', cacheKey: 'dQw4w9WgXcQ', sourceType: 'YouTube' });
  });

  // The id becomes a file name in the data dir, so only the 11 url-safe
  // characters of a real YouTube id pass.
  it.each([
    'https://www.youtube.com/watch?v=..%2F..%2Fetc%2Fcron.d%2Fx',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ;rm',
    'https://youtu.be/short',
    'https://www.youtube.com/embed/dQw4w9WgXcQdQw4w9WgXcQ',
  ])('rejects a YouTube id that is not 11 url-safe characters: %s', (url) => {
    expect(() => offlineSource(url)).toThrow('Invalid YouTube video ID');
  });

  // yt-dlp gets the string as an argument, so a value that is not a URL
  // (an option, a path, a data: URL) is refused before it gets there.
  it.each([
    '--exec "id" https://youtu.be/dQw4w9WgXcQ',
    '-o /tmp/x youtube.com/watch?v=dQw4w9WgXcQ',
    'file:///etc/passwd',
    'data:text/plain,youtu.be/dQw4w9WgXcQ',
    '/data/other-task.mp4',
  ])('rejects a value that is not an http(s) URL: %s', (url) => {
    expect(() => offlineSource(url)).toThrow(/^youtubeUrl /);
  });

  it.each([
    ['https://www.facebook.com/100064500710523/videos/985543467438673', 'fb-985543467438673'],
    ['https://m.facebook.com/somepage/videos/meeting-24-06/985543467438673/', 'fb-985543467438673'],
    ['https://mbasic.facebook.com/100064500710523/videos/985543467438673', 'fb-985543467438673'],
    ['https://www.facebook.com/watch/?v=985543467438673', 'fb-985543467438673'],
    // An opaque share code, not the numeric id: yt-dlp follows Facebook's redirect to the
    // canonical video URL. It is stable, so it works as a cache key.
    ['https://www.facebook.com/share/v/1JGm6KHxyJ/', 'fb-1JGm6KHxyJ'],
    ['https://fb.watch/aBcD3fGh1/', 'fb-aBcD3fGh1'],
  ])('keys the Facebook URL %s as %s', (url, cacheKey) => {
    expect(offlineSource(url)).toMatchObject({ kind: 'yt-dlp', cacheKey, sourceType: 'Facebook' });
  });

  it('keys our own Spaces object by its name, so it never reaches yt-dlp', () => {
    vi.stubEnv('DO_SPACES_BUCKET', 'opencouncil');
    vi.stubEnv('DO_SPACES_ENDPOINT', 'https://fra1.digitaloceanspaces.com');
    try {
      expect(offlineSource('https://opencouncil.fra1.digitaloceanspaces.com/council-meeting-videos/athens-2026-10-01_v3.mp4'))
        .toEqual({ kind: 'spaces', cacheKey: 'athens-2026-10-01_v3', sourceType: 'Spaces' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A lookup resolves these: yt-dlp knows more URL forms than we parse, and a page
  // that is not a video fails there as unsupported.
  it.each([
    'https://youtube.com/watch',
    'https://www.youtube.com/@somecity/streams',
    'https://www.facebook.com/somepage',
    'https://www.facebook.com/somepage/videos/123abc',
    'https://youtube.com.example.org/watch?v=dQw4w9WgXcQ',
    'https://vimeo.com/event/6265464',
    'https://mediampi.krakow.pl/mktv/2026/10/20261021_RMK__LXIII_CZ4_720.mp4',
  ])('leaves %s to the lookup', (url) => {
    expect(offlineSource(url)).toBeUndefined();
  });
});

describe('formatBytes', () => {
  it('formats bytes under 1 KB', () => {
    expect(formatBytes(500)).toBe('500 B');
  });

  it('formats kilobytes', () => {
    expect(formatBytes(1024)).toBe('1 KB');
  });

  it('formats megabytes', () => {
    expect(formatBytes(1048576)).toBe('1 MB');
  });

  it('formats with decimal precision', () => {
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('formats gigabytes', () => {
    expect(formatBytes(1073741824)).toBe('1 GB');
  });
});

describe('parseLoudnormStats', () => {
  const sampleStderr = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'input.mp4':
  Duration: 01:23:45.67, start: 0.000000
Stream mapping:
  Stream #0:1 -> #0:0 (aac (native) -> pcm_s16le (native))
[Parsed_loudnorm_0 @ 0x5555555]
{
	"input_i" : "-27.10",
	"input_tp" : "-8.34",
	"input_lra" : "14.20",
	"input_thresh" : "-37.65",
	"output_i" : "-14.02",
	"output_tp" : "-1.50",
	"output_lra" : "11.00",
	"output_thresh" : "-24.57",
	"normalization_type" : "dynamic",
	"target_offset" : "0.02"
}
size=N/A time=01:23:45.67 bitrate=N/A speed= 125x
`;

  it('extracts loudnorm stats from ffmpeg stderr', () => {
    const stats = parseLoudnormStats(sampleStderr);
    expect(stats).toEqual({
      input_i: '-27.10',
      input_tp: '-8.34',
      input_lra: '14.20',
      input_thresh: '-37.65',
    });
  });

  it('throws when no JSON block is found', () => {
    expect(() => parseLoudnormStats('no json here')).toThrow(
      'Could not find loudnorm JSON',
    );
  });

  it('throws when required fields are missing', () => {
    const incomplete = '{ "input_i" : "-14.0", "input_tp" : "-1.5" }';
    expect(() => parseLoudnormStats(incomplete)).toThrow(
      'Missing loudnorm field',
    );
  });
});

describe('needsLoudnormCorrection', () => {
  const stats = (input_i: string, input_tp: string) => ({
    input_i,
    input_tp,
    input_lra: '11.00',
    input_thresh: '-25.00',
  });

  it('skips correction when loudness is within tolerance', () => {
    expect(needsLoudnormCorrection(stats('-14.46', '-2.10'))).toBe(false);
  });

  it('skips correction for an already-normalized file measuring at the target', () => {
    expect(needsLoudnormCorrection(stats('-14.00', '-1.50'))).toBe(false);
  });

  // The AAC re-encode overshoots the true-peak limiter (observed: TP went
  // +0.69 → +1.98 dBTP through one normalize cycle), so TP alone must not
  // trigger normalization — it would re-normalize the same file on every
  // rerun without ever converging.
  it('does not re-normalize for true-peak overshoot when loudness is on target', () => {
    expect(needsLoudnormCorrection(stats('-14.64', '1.98'))).toBe(false);
  });

  it('corrects when the audio is too quiet', () => {
    expect(needsLoudnormCorrection(stats('-27.10', '-8.34'))).toBe(true);
  });

  it('corrects when the audio is too loud', () => {
    expect(needsLoudnormCorrection(stats('-11.20', '-3.00'))).toBe(true);
  });

  // Silent audio measures -inf, which ffmpeg's pass 2 rejects outright
  // (`measured_I` must be in [-99, 0]) — normalizing it is never the answer.
  it('does not correct when the measurement is not a parseable number', () => {
    expect(needsLoudnormCorrection(stats('-inf', '-inf'))).toBe(false);
  });
});

describe('isSilentAudio', () => {
  const stats = (input_i: string) => ({
    input_i,
    input_tp: '-1.50',
    input_lra: '11.00',
    input_thresh: '-25.00',
  });

  // Both production occurrences (chania 10/08, chalandri 29/07) measured -inf
  it('treats digital silence as silent', () => {
    expect(isSilentAudio(stats('-inf'))).toBe(true);
  });

  it('treats a measurable but sub-floor level as silent', () => {
    expect(isSilentAudio(stats('-72.53'))).toBe(true);
  });

  it('accepts badly under-recorded but usable audio', () => {
    expect(isSilentAudio(stats('-45.00'))).toBe(false);
  });

  it('accepts normal audio', () => {
    expect(isSilentAudio(stats('-27.10'))).toBe(false);
  });
});

describe('parseVideoStartShift', () => {
  // Facebook download (samothraki oct26_2026): edit list media time 10640/16000
  it('measures the shift that the edit list hides', () => {
    expect(parseVideoStartShift('0.000000', '0.665000')).toBeCloseTo(0.665);
  });

  it('is zero when the edit list does not move the first frame', () => {
    expect(parseVideoStartShift('0.000000', '0.000000')).toBe(0);
  });

  it('is zero for a file with no video stream (ffprobe prints nothing)', () => {
    expect(parseVideoStartShift('', '')).toBe(0);
  });

  it('is zero when ffprobe prints N/A', () => {
    expect(parseVideoStartShift('N/A', 'N/A')).toBe(0);
  });
});

describe('buildRewriteArgs', () => {
  const FILTER = 'loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=-27.1:linear=true';

  it('normalizes loudness: re-encodes the audio, copies the video, keeps the timestamps', () => {
    expect(buildRewriteArgs('in.mp4', 'out.mp4', { loudnormFilter: FILTER, rebuildVideoDts: false })).toEqual([
      '-i', 'in.mp4', '-c:v', 'copy', '-af', FILTER, '-c:a', 'aac', '-b:a', '128k', '-y', 'out.mp4',
    ]);
  });

  it('rebuilds the video decode timestamps in the same pass as loudness normalization', () => {
    expect(buildRewriteArgs('in.mp4', 'out.mp4', { loudnormFilter: FILTER, rebuildVideoDts: true })).toEqual([
      '-fflags', '+igndts', '-i', 'in.mp4', '-c:v', 'copy', '-af', FILTER, '-c:a', 'aac', '-b:a', '128k', '-y', 'out.mp4',
    ]);
  });

  // The fast-request and within-tolerance cases: a remux only, both streams copied
  it('rebuilds the video decode timestamps without touching the audio', () => {
    expect(buildRewriteArgs('in.mp4', 'out.mp4', { loudnormFilter: null, rebuildVideoDts: true })).toEqual([
      '-fflags', '+igndts', '-i', 'in.mp4', '-c:v', 'copy', '-c:a', 'copy', '-y', 'out.mp4',
    ]);
  });
});

describe('parseFrameSeconds', () => {
  it('reads a rational frame rate', () => {
    expect(parseFrameSeconds('30000/1001')).toBeCloseTo(1001 / 30000);
  });

  // Facebook's variable frame rate (samothraki oct26_2026)
  it('reads an uneven average frame rate', () => {
    expect(parseFrameSeconds('14111400/526567')).toBeCloseTo(526567 / 14111400);
  });

  it('is null for an unknown rate (ffprobe prints 0/0, or nothing without a video stream)', () => {
    expect(parseFrameSeconds('0/0')).toBeNull();
    expect(parseFrameSeconds('')).toBeNull();
  });
});

describe('isVideoStartShifted', () => {
  const FPS30 = 1 / 30;

  it('flags the Facebook decode delay (samothraki: 0.665 s at ~27 fps, 2.938 s at ~15 fps)', () => {
    expect(isVideoStartShifted(0.665, 1 / 26.8)).toBe(true);
    expect(isVideoStartShifted(2.938, 1 / 15)).toBe(true);
  });

  it('leaves a normal one- or two-frame delay alone', () => {
    expect(isVideoStartShifted(0.033, FPS30)).toBe(false);
    expect(isVideoStartShifted(0.067, FPS30)).toBe(false);
  });

  // A rebuilt low-frame-rate file still starts two frames in; it must not be rebuilt on every run
  it('leaves a two-frame delay alone at a low frame rate, even above 0.1 s', () => {
    expect(isVideoStartShifted(0.267, 1 / 7.5)).toBe(false);
  });

  it('uses the time bound alone when the frame rate is unknown', () => {
    expect(isVideoStartShifted(0.665, null)).toBe(true);
    expect(isVideoStartShifted(0.08, null)).toBe(false);
  });
});

describe('downloadUntilComplete', () => {
  const CONFIG: CompleteDownloadConfig = {
    maxWaitMs: 90 * 60_000,
    pollIntervalMs: 3 * 60_000,
    botCheckBackoffMs: 10 * 60_000,
    completenessRatio: 0.98,
    minShortfallSeconds: 120,
  };

  const RAW: RawVideo = { combined: 'v.mp4' };

  // A fake clock that `sleep` advances, so timeout logic runs without real waiting.
  function makeClock() {
    let t = 0;
    return { now: () => t, sleep: vi.fn(async (ms: number) => { t += ms; }) };
  }

  function makeDeps(overrides: Partial<CompleteDownloadDeps> = {}): CompleteDownloadDeps {
    const clock = makeClock();
    return {
      download: vi.fn().mockResolvedValue(RAW),
      getInfo: vi.fn().mockResolvedValue({ liveStatus: 'was_live', durationSec: 7200 }),
      probeDurationSeconds: vi.fn().mockResolvedValue(7200),
      dropCachedMedia: vi.fn(),
      downloadedBytes: vi.fn().mockReturnValue(0),
      isRetryable: (err) => !isPermanentMediaError(err),
      sleep: clock.sleep,
      now: clock.now,
      ...overrides,
    };
  }

  it('returns the raw download immediately when it is already complete (D ≈ M)', async () => {
    const deps = makeDeps();

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(deps.dropCachedMedia).not.toHaveBeenCalled();
  });

  it('retries a short (still-processing) download until it becomes complete', async () => {
    // VOD still processing → first download is truncated, later one is full.
    const probeDurationSeconds = vi.fn()
      .mockResolvedValueOnce(600)   // 600s of a ~7200s recording
      .mockResolvedValueOnce(7200); // now complete
    const deps = makeDeps({ probeDurationSeconds });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(deps.dropCachedMedia).toHaveBeenCalledTimes(1); // partial dropped before retry
    expect(deps.sleep).toHaveBeenCalledTimes(1);
  });

  it('accepts against a fresh, smaller M that the stale first M would reject (M shrinks toward truth)', async () => {
    // M over-reports while the VOD processes; a frozen first M would retry a genuinely
    // complete shorter recording until maxWait. The fresh per-attempt fetch must win.
    const getInfo = vi.fn()
      .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 })
      .mockResolvedValueOnce({ liveStatus: 'was_live', durationSec: 650 });
    const probeDurationSeconds = vi.fn()
      .mockResolvedValueOnce(600)
      .mockResolvedValueOnce(645); // complete vs fresh M=650; hopeless vs stale M=7200
    const deps = makeDeps({ getInfo, probeDurationSeconds });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(2);
  });

  it('does not retry a download its source says is not retryable (a file or Spaces object fails the same way again)', async () => {
    const download = vi.fn().mockRejectedValue(new Error('HTTP error getting url: status: 404 Not Found'));
    const deps = makeDeps({ download, getInfo: vi.fn().mockResolvedValue({}), isRetryable: () => false });

    const err = await downloadUntilComplete('https://cdn.example.com/v.mp4', deps, CONFIG)
      .catch((e) => e as Error) as Error;

    expect(err.message).toContain('404');
    expect(download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('fails fast on a permanently-gone YouTube video instead of burning the full wait', async () => {
    const download = vi.fn().mockRejectedValue(new Error('ERROR: [youtube] x: Video unavailable'));
    const deps = makeDeps({ download });

    const err = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG)
      .catch((e) => e as Error) as Error;

    expect(err.message).toContain('Video unavailable');
    expect(download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('retries when the download itself throws (still-processing VOD), then succeeds', async () => {
    const download = vi.fn()
      .mockRejectedValueOnce(new Error('yt-dlp: HTTP Error 403')) // fails while still processing
      .mockResolvedValueOnce(RAW);
    const deps = makeDeps({ download });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(download).toHaveBeenCalledTimes(2);
    expect(deps.dropCachedMedia).toHaveBeenCalledTimes(1);
    expect(deps.sleep).toHaveBeenCalledTimes(1);
  });

  // When each download started, from the order of the mock calls and the slept time before them.
  function attemptMinutes(deps: CompleteDownloadDeps): number[] {
    const sleep = vi.mocked(deps.sleep).mock;
    return vi.mocked(deps.download).mock.invocationCallOrder.map((order) =>
      sleep.calls.reduce((sum, [ms], i) => sleep.invocationCallOrder[i] < order ? sum + ms / 60_000 : sum, 0));
  }

  const BOT_CHECK = 'ERROR: [youtube] x: Sign in to confirm you\u2019re not a bot. Use --cookies';

  it('backs off with a growing wait on bot checks, and names them when it gives up', async () => {
    const download = vi.fn().mockRejectedValue(new Error(BOT_CHECK));
    const deps = makeDeps({ download, getInfo: vi.fn().mockRejectedValue(new Error(BOT_CHECK)) });

    const err = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG)
      .catch((e) => e as Error) as Error;

    expect(attemptMinutes(deps)).toEqual([0, 10, 30, 70]);
    expect(download).toHaveBeenCalledTimes(4);
    expect(err.message).toContain('bot check refused requests from our address');
    expect(err.message).not.toContain("hadn't finished processing");
  });

  it.each([
    ['refused', { download: vi.fn().mockRejectedValue(new Error(BOT_CHECK)) }],
    ['partial', { probeDurationSeconds: vi.fn().mockResolvedValue(600) }],
  ])('fails inside its last download when it gives up, and in no earlier one (%s)', async (_name, overrides) => {
    const ended: string[] = [];
    const step: MediaRunStep = (key, work) => work(() => { }).then(
      result => { ended.push(key); return result; },
      error => { ended.push(`${key} failed`); throw error; },
    );

    await expect(downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', makeDeps(overrides), CONFIG, step)).rejects.toThrow('not downloadable within');

    expect(ended.length).toBeGreaterThan(3);
    expect(ended.at(-1)).toBe('download failed');
    expect(ended.filter(e => e.endsWith('failed'))).toHaveLength(1);
  });

  it('backs off when only the lookup meets the bot check and the download comes back partial', async () => {
    const getInfo = vi.fn()
      .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 })
      .mockRejectedValue(new Error(BOT_CHECK));
    const probeDurationSeconds = vi.fn()
      .mockResolvedValueOnce(600)
      .mockResolvedValueOnce(650)
      .mockResolvedValueOnce(700)
      .mockResolvedValueOnce(7200);
    const deps = makeDeps({ getInfo, probeDurationSeconds });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW); // a complete download is accepted, bot check or not
    expect(attemptMinutes(deps)).toEqual([0, 3, 13, 33]);
  });

  it('ends a long bot check wait soon after the task is cancelled', async () => {
    const download = vi.fn().mockRejectedValue(new Error(BOT_CHECK));
    const deps = makeDeps({ download });
    const cancelled = new Error('cancelled');
    const step: MediaRunStep = (_key, work) => work(() => { if (deps.now() >= 5 * 60_000) throw cancelled; });

    await expect(downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG, step)).rejects.toBe(cancelled);

    expect(deps.now()).toBe(6 * 60_000); // the next slice after 5 min, not the full 10
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('returns to the normal interval when the failure after a bot check is another one', async () => {
    const download = vi.fn()
      .mockRejectedValueOnce(new Error(BOT_CHECK))
      .mockRejectedValueOnce(new Error('yt-dlp: HTTP Error 403'))
      .mockRejectedValueOnce(new Error(BOT_CHECK))
      .mockResolvedValueOnce(RAW);
    const deps = makeDeps({ download });

    await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(attemptMinutes(deps)).toEqual([0, 10, 13, 23]);
  });

  it('stops sampling the live status during a download once a sample meets the bot check', async () => {
    vi.useFakeTimers();
    try {
      const getInfo = vi.fn()
        .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 })
        .mockRejectedValue(new Error(BOT_CHECK));
      const download = vi.fn(() => new Promise<RawVideo>((resolve) => setTimeout(() => resolve(RAW), 30 * 60_000)));
      const done = downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', makeDeps({ getInfo, download }), CONFIG);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await done;
      expect(getInfo).toHaveBeenCalledTimes(2); // the attempt's own lookup and one sample
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up with an informative error after the max wait', async () => {
    const deps = makeDeps({ probeDurationSeconds: vi.fn().mockResolvedValue(600) }); // never completes
    const steps: string[] = [];
    const counts: number[] = [];
    const step: MediaRunStep = (key, work) => {
      steps.push(key);
      return work((done, total) => { if (key === 'wait') counts.push(done / total); });
    };

    const err = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG, step)
      .catch((e) => e as Error) as Error;

    expect(err.message).toMatch(/not downloadable within \d+min/);
    expect(err.message).toContain('got 600s of ~7200s'); // the shortfall is surfaced
    expect((deps.download as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
    // The wait is a step of its own between two downloads, and counts up to the maximum wait.
    expect(steps.slice(0, 3)).toEqual(['download', 'wait', 'download']);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(counts.at(-1)).toBeGreaterThan(0.5);
    expect(Math.max(...counts)).toBeLessThanOrEqual(1);
  });

  it('accepts the first download when there is no reported duration (non-YouTube source)', async () => {
    const deps = makeDeps({
      download: vi.fn().mockResolvedValue(RAW),
      getInfo: vi.fn().mockResolvedValue({}), // non-YouTube: nothing to verify against
      probeDurationSeconds: vi.fn().mockResolvedValue(123),
    });

    const result = await downloadUntilComplete('https://cdn.example.com/v.mp4', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
    // With no M there is nothing to verify, so the file must not be probed at all —
    // a valid recording whose container reports no duration would otherwise fail the task.
    expect(deps.probeDurationSeconds).not.toHaveBeenCalled();
  });

  it.each([
    'ERROR: Unsupported URL: https://www.krakow.pl/',
    'ERROR: [vimeo:event] 6265464: Cannot download embed-only video without embedding URL.',
  ])('fails at the lookup, before any download, when it says waiting cannot help: %s', async (message) => {
    const deps = makeDeps({ getInfo: vi.fn().mockRejectedValue(new Error(message)) });

    const err = await downloadUntilComplete('https://example.org/page', deps, CONFIG)
      .catch((e) => e as Error) as Error;

    expect(err.message).toBe(message);
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('accepts the download when fetching video info fails (no M to verify against)', async () => {
    // A metadata fetch hiccup must not fail or stall an otherwise good download —
    // same behavior as sources with no reported duration.
    const deps = makeDeps({
      getInfo: vi.fn().mockRejectedValue(new Error('yt-dlp: network unreachable')),
      probeDurationSeconds: vi.fn().mockResolvedValue(600),
    });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('falls back to the last known duration when getInfo fails mid-loop (a metadata blip must not accept a partial)', async () => {
    // Observed live: YouTube's "sign in to confirm you're not a bot" wave can break the
    // metadata fetch while a (partial) download still succeeds. Without a remembered M,
    // attempt 2 would be accepted unverified.
    const getInfo = vi.fn()
      .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 })
      .mockRejectedValueOnce(new Error('Sign in to confirm you are not a bot'))
      .mockResolvedValueOnce({ liveStatus: 'was_live', durationSec: 7200 });
    const probeDurationSeconds = vi.fn()
      .mockResolvedValueOnce(600)   // attempt 1: partial (M known: 7200)
      .mockResolvedValueOnce(650)   // attempt 2: still partial — must be judged against the remembered M
      .mockResolvedValueOnce(7200); // attempt 3: complete
    const deps = makeDeps({ getInfo, probeDurationSeconds });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(deps.download).toHaveBeenCalledTimes(3); // attempt 2 was rejected, not accepted
  });

  it('accepts a download that is short only within the absolute tolerance (trimmed pre-roll / gaps)', async () => {
    const deps = makeDeps({
      getInfo: vi.fn().mockResolvedValue({ liveStatus: 'was_live', durationSec: 1000 }),
      probeDurationSeconds: vi.fn().mockResolvedValue(900), // 100s short, below the 120s floor
    });

    const result = await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(result).toEqual(RAW);
  });

  it('drops the partial BEFORE the retry re-downloads (so it does not reuse the cached partial)', async () => {
    // downloadYTV reuses any non-empty cached .mp4, so a partial must be removed before the
    // next attempt — otherwise the retry re-grabs the same partial forever.
    const order: string[] = [];
    const download = vi.fn(async () => { order.push('download'); return RAW; });
    const dropCachedMedia = vi.fn(() => { order.push('drop'); });
    const probeDurationSeconds = vi.fn()
      .mockResolvedValueOnce(600)   // attempt 1: partial
      .mockResolvedValueOnce(7200); // attempt 2: complete
    const deps = makeDeps({ download, dropCachedMedia, probeDurationSeconds });

    await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

    expect(order).toEqual(['download', 'drop', 'download']);
  });

  it('samples live_status on a timer DURING a long download, even when yt-dlp emits no progress ticks', async () => {
    // One throttled download attempt can span the whole post_live window; without
    // mid-download sampling the post_live→was_live flip time is never observed —
    // and that clear-time distribution is the data the next iteration decides on.
    // Observed in the wild: the DVR/fragmented downloader for a post_live VOD emits
    // almost no progress callbacks, so sampling must not depend on ticks.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const getInfo = vi.fn()
        .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 }) // attempt start
        .mockResolvedValue({ liveStatus: 'was_live', durationSec: 7200 });     // mid-download samples
      let finishDownload!: (v: RawVideo) => void;
      const download = vi.fn(() => new Promise<RawVideo>((resolve) => { finishDownload = resolve; }));
      const deps = makeDeps({ download, getInfo });

      const result = downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);
      await vi.advanceTimersByTimeAsync(0);                      // attempt-start getInfo, download begins
      await vi.advanceTimersByTimeAsync(CONFIG.pollIntervalMs);  // 1st mid-download sample
      await vi.advanceTimersByTimeAsync(CONFIG.pollIntervalMs);  // 2nd mid-download sample
      finishDownload(RAW);
      await expect(result).resolves.toEqual(RAW);

      expect(getInfo).toHaveBeenCalledTimes(3); // attempt start + two timer samples, zero ticks needed
      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toContain('was post_live'); // the flip was captured DURING the download
    } finally {
      vi.useRealTimers();
      logSpy.mockRestore();
    }
  });

  it('logs a heartbeat with downloaded bytes when a sample shows no status change (no-flip must be derivable from the log)', async () => {
    // Absence of a transition line only proves "no flip" if the log also shows the
    // sampler was alive and checking — otherwise a dead sampler reads as a quiet VOD.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const getInfo = vi.fn().mockResolvedValue({ liveStatus: 'post_live', durationSec: 7200 });
      const downloadedBytes = vi.fn().mockReturnValue(87 * 1024 * 1024);
      let finishDownload!: (v: RawVideo) => void;
      const download = vi.fn(() => new Promise<RawVideo>((resolve) => { finishDownload = resolve; }));
      const deps = makeDeps({ download, getInfo, downloadedBytes });

      const result = downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CONFIG.pollIntervalMs); // sample: unchanged → heartbeat
      finishDownload(RAW);
      await expect(result).resolves.toEqual(RAW);

      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toContain('still post_live');
      expect(logged).toContain('87 MB');

      // The sampler must die with the attempt — a leaked interval would poll yt-dlp
      // every few minutes forever in the long-lived server process.
      await vi.advanceTimersByTimeAsync(CONFIG.pollIntervalMs);
      expect(getInfo).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      logSpy.mockRestore();
    }
  });

  it('logs when a mid-download live_status check fails (a broken sampler must not read as "no flip")', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const getInfo = vi.fn()
        .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 }) // attempt start
        .mockRejectedValue(new Error('Sign in to confirm you are not a bot')); // samples fail
      let finishDownload!: (v: RawVideo) => void;
      const download = vi.fn(() => new Promise<RawVideo>((resolve) => { finishDownload = resolve; }));
      const deps = makeDeps({ download, getInfo });

      const result = downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CONFIG.pollIntervalMs); // sample fails → must be visible
      finishDownload(RAW);
      await expect(result).resolves.toEqual(RAW);

      const warned = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(warned).toContain('live_status check failed');
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  it('fails fast on a Facebook login wall instead of burning the full wait (waiting cannot fix it)', async () => {
    // Exact message shape from yt-dlp: the facebook extractor calls raise_login_required()
    // on "You must log in to continue" pages, whose default message is below.
    const download = vi.fn().mockRejectedValue(new Error(
      'ERROR: [facebook] 985543467438673: This video is only available for registered users. Use --cookies for the authentication.'));
    const deps = makeDeps({ download });

    const err = await downloadUntilComplete(
      'https://www.facebook.com/somepage/videos/985543467438673', deps, CONFIG)
      .catch((e) => e as Error) as Error;

    expect(err.message).toContain('registered users');
    expect(download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  // Exact messages from yt-dlp 2026.08.19: KEX TV's domain-restricted videos, and a
  // Vimeo video served only as FairPlay-encrypted HLS.
  it.each([
    ['https://vimeo.com/event/6265464',
      'ERROR: [vimeo:event] 6265464: Cannot download embed-only video without embedding URL. Please call yt-dlp with the URL of the page that embeds this video.'],
    ['https://vimeo.com/1234971994',
      'ERROR: [vimeo] 1234971994: The web client only works when logged-in. Use --cookies, --cookies-from-browser, --username and --password, --netrc-cmd, or --netrc (vimeo) to provide account credentials.'],
    ['https://player.vimeo.com/video/76979871',
      'ERROR: This format is DRM protected; Try selecting another format with --format or add --check-formats to automatically fallback to the next best format'],
  ])('fails fast on a Vimeo video waiting cannot fix (%s)', async (url, message) => {
    const download = vi.fn().mockRejectedValue(new Error(message));
    const deps = makeDeps({ download });

    const err = await downloadUntilComplete(url, deps, CONFIG).catch((e) => e as Error) as Error;

    expect(err.message).toBe(message);
    expect(download).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('retries a Facebook download failure (post-live VOD may still be processing), then succeeds', async () => {
    // yt-dlp wraps ANY Facebook interstitial as 'The video is not available, Facebook
    // said: "..."' — including the transient page served while a post-live VOD is
    // processing — so that wrapper must stay retryable, not permanent.
    const download = vi.fn()
      .mockRejectedValueOnce(new Error(
        'ERROR: [facebook] 985543467438673: The video is not available, Facebook said: "This content isn\'t available right now"'))
      .mockRejectedValueOnce(new Error('ERROR: [facebook] Cannot parse data'))
      .mockResolvedValueOnce(RAW);
    const deps = makeDeps({ download });

    const result = await downloadUntilComplete(
      'https://www.facebook.com/somepage/videos/985543467438673', deps, CONFIG);

    expect(result).toEqual(RAW);
    expect(download).toHaveBeenCalledTimes(3);
    expect(deps.sleep).toHaveBeenCalledTimes(2);
  });

  it('logs live_status transitions across attempts (data-gathering, not gating)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const getInfo = vi.fn()
        .mockResolvedValueOnce({ liveStatus: 'post_live', durationSec: 7200 })
        .mockResolvedValueOnce({ liveStatus: 'was_live', durationSec: 7200 });
      const probeDurationSeconds = vi.fn()
        .mockResolvedValueOnce(600)
        .mockResolvedValueOnce(7200);
      const deps = makeDeps({ getInfo, probeDurationSeconds });

      await downloadUntilComplete('https://youtu.be/dQw4w9WgXcQ', deps, CONFIG);

      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toContain('live_status=post_live');
      expect(logged).toContain('live_status=was_live');
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('isCachedMediaFor', () => {
  const videoId = 'EcGyyyrLNhQ';

  it('matches the downloaded media and yt-dlp intermediates', () => {
    expect(isCachedMediaFor(videoId, videoId)).toBe(true);
    expect(isCachedMediaFor(videoId, `${videoId}.mp4`)).toBe(true);
    expect(isCachedMediaFor(videoId, `${videoId}.mp3`)).toBe(true);
    expect(isCachedMediaFor(videoId, `${videoId}.f399.mp4`)).toBe(true);
    expect(isCachedMediaFor(videoId, `${videoId}.mp4.part`)).toBe(true);
  });

  it('matches the split audio derived from it', () => {
    expect(isCachedMediaFor(videoId, `${videoId}_segment_0_0-620.mp3`)).toBe(true);
    expect(isCachedMediaFor(videoId, `${videoId}_full_0-880.mp3`)).toBe(true);
  });

  it('leaves a Spaces-sourced sibling task alone', () => {
    // A Spaces reprocess takes its videoId from the object basename, so `<id>_v1` is
    // another task's own media — not a variant of this video's.
    expect(isCachedMediaFor(videoId, `${videoId}_v1.mp3`)).toBe(false);
    expect(isCachedMediaFor(videoId, `${videoId}_v1.mp4`)).toBe(false);
    expect(isCachedMediaFor(videoId, `${videoId}_v1_full_0-880.mp3`)).toBe(false);
  });

  it('does not match a different video whose id merely shares the prefix', () => {
    expect(isCachedMediaFor(videoId, `${videoId}v1.mp3`)).toBe(false);
    expect(isCachedMediaFor(videoId, `${videoId}X.mp4`)).toBe(false);
    expect(isCachedMediaFor(videoId, 'otherId.mp4')).toBe(false);
  });
});

describe('a failed yt-dlp call in a download', () => {
  const PROXY = 'http://user:PROXYPASS@127.0.0.2:1';
  let dir: string;

  // A stand-in for the yt-dlp binary. The lookup (`-O`) of a YouTube URL succeeds; any
  // other call fails the way FAKE_MODE says.
  const FAKE_YTDLP = `
const args = process.argv.slice(2);
const url = args[args.length - 1];
if (process.env.FAKE_MODE === 'unsupported') {
  process.stderr.write('[debug] Command-line config: ' + JSON.stringify(args) + '\\nERROR: Unsupported URL: ' + url + '\\n');
  process.exit(1);
}
if (process.env.FAKE_MODE === 'logged_in') {
  process.stderr.write('ERROR: [generic] Unable to extract something: ' + 'x'.repeat(450) + '\\n' +
    'ERROR: [vimeo] 123: ' + 'y'.repeat(120) + ' This video only works when logged-in. Use --cookies-from-browser ...\\n');
  process.exit(1);
}
if (process.env.FAKE_MODE === 'print') {
  process.stdout.write(process.env.FAKE_STDOUT + '\\n');
  process.exit(0);
}
if (process.env.FAKE_MODE === 'proxy_then_noise') {
  process.stderr.write('ERROR: [youtube] x: Private video, asked through ' + args[args.indexOf('--proxy') + 1] + '\\n' + 'WARNING: cleaning up\\n'.repeat(50));
  process.exit(1);
}
if (process.env.FAKE_MODE === 'hang' || (process.env.FAKE_MODE === 'hang_download' && !args.includes('-O'))) {
  require('fs').writeFileSync(process.env.FAKE_STARTED, '');
  setInterval(() => {}, 1000);
  return;
}
if (args.includes('-O')) {
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ', duration: 60 }) + '\\n');
  process.exit(0);
}
for (let i = 0; i < 2000; i++) process.stderr.write('WARNING: [youtube] warning ' + i + ' for ' + url + '\\n');
process.exit(1);
`;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-failure-'));
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, `#!${process.execPath}\n${FAKE_YTDLP}`, { mode: 0o755 });
    vi.stubEnv('YTDLP_BIN_PATH', fake);
    vi.stubEnv('YTDLP_PROXY', PROXY);
    vi.stubEnv('YTDLP_AUTO_UPDATE', 'false');
    vi.stubEnv('DATA_DIR', path.join(dir, 'data'));
    vi.stubEnv('LIVESTREAM_DOWNLOAD_MAX_WAIT_MS', '1');
    vi.stubEnv('LIVESTREAM_DOWNLOAD_POLL_MS', '1');
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // downloadYTV.ts reads YTDLP_BIN_PATH when it loads.
  const loadDownloadMedia = async () => (await import('./downloadYTV.js')).downloadMedia;

  it('prints neither the query of the URL nor the proxy password when a lookup fails', async () => {
    vi.stubEnv('FAKE_MODE', 'unsupported');
    const downloadMedia = await loadDownloadMedia();

    const error = await downloadMedia('http://127.0.0.1:1/page.html?token=SECRETTOK').catch((e: unknown) => e);

    expect((error as Error).name).toBe('MediaDownloadError');
    const printed = inspect(error);
    expect(printed).not.toContain('SECRETTOK');
    expect(printed).not.toContain('PROXYPASS');
    expect((error as Error).message).toBe('ERROR: Unsupported URL: http://127.0.0.1:1 ' +
      '(Send the URL of a video page, a page that embeds a video player, or a media file.)');
  }, 20_000);

  it('keeps the class of an ERROR line that more than 500 chars follow, without the proxy', async () => {
    vi.stubEnv('FAKE_MODE', 'proxy_then_noise');
    vi.spyOn(console, 'warn').mockImplementation(() => { });
    const downloadMedia = await loadDownloadMedia();

    const error = await downloadMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ').catch((e: unknown) => e);

    expect(error).toMatchObject({
      name: 'MediaDownloadError',
      message: 'ERROR: [youtube] x: Private video, asked through <proxy>',
      mediaFailure: { reason: 'unavailable', retryable: false },
    });
    expect(inspect(error)).not.toMatch(/PROXYPASS|127\.0\.0\.1/);
  }, 20_000);

  describe.each([
    'http://user:PROXYPASS@proxy.invalid:1080',
    'socks5://user:PROXYPASS@proxy.invalid:1080',
    'user:PROXYPASS@proxy.invalid:1080',
  ])('with the proxy %s in the media info', (proxy) => {
    it.each([
      ['an unreadable line', `{"title": "via ${proxy}"`, 'yt-dlp printed unreadable media info: {"title": "via <proxy>"'],
      ['a line without an id', `{"title": "via ${proxy}"}`, 'yt-dlp media info lacks an extractor or id: {"title": "via <proxy>"}'],
      // The message quotes 200 chars: here they end inside the proxy
      ['a proxy at the cut', `{"title": "${'x'.repeat(200 - 11 - proxy.indexOf('.invalid'))}${proxy}"}`, 'yt-dlp media info lacks an extractor or id: {"title": "xxx'],
    ])('reports %s without the proxy', async (_case, stdout, message) => {
      vi.stubEnv('YTDLP_PROXY', proxy);
      vi.stubEnv('FAKE_MODE', 'print');
      vi.stubEnv('FAKE_STDOUT', stdout);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
      const { inspectMedia, downloadMedia } = await import('./downloadYTV.js');

      const inspected = await inspectMedia('http://127.0.0.1:9/video');
      const error = await downloadMedia('http://127.0.0.1:9/video').catch((e: unknown) => e);

      expect(inspected).toMatchObject({ supported: false, reason: 'error', message: expect.stringContaining(message) });
      expect((error as Error).name).toBe('MediaDownloadError');
      expect(inspect([inspected, error, warn.mock.calls], { depth: null })).not.toMatch(/PROXYPASS|proxy\.invalid|@proxy/);
    }, 20_000);
  });

  it('names the time limit when a lookup hangs', async () => {
    vi.stubEnv('FAKE_MODE', 'hang');
    vi.stubEnv('FAKE_STARTED', path.join(dir, 'started'));
    const { setTimeout: realSetTimeout } = globalThis;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, ms === 60_000 ? 200 : ms)) as typeof setTimeout);
    const { inspectMedia } = await import('./downloadYTV.js');

    expect(await inspectMedia('http://127.0.0.1:9/video')).toMatchObject({
      supported: false, reason: 'error', retryable: true, message: 'yt-dlp did not finish within its time limit of 60s',
    });
  }, 20_000);

  it.each(['hang', 'hang_download'])('ends a cancelled call as a cancel, not as a yt-dlp failure (%s)', async (mode) => {
    const started = path.join(dir, 'started');
    vi.stubEnv('FAKE_MODE', mode);
    vi.stubEnv('FAKE_STARTED', started);
    const downloadMedia = await loadDownloadMedia();
    const { newTaskControl, runWithTaskControl } = await import('../lib/taskControl.js');
    const control = newTaskControl('t');

    const result = runWithTaskControl(control, () => downloadMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), { timeout: 10_000, interval: 20 });
    control.cancel.abort();

    expect(await result).toMatchObject({ name: 'TaskCancelledError', message: 'Task cancelled while yt-dlp was running' });
  }, 20_000);

  it('names the class and its hint when a long later ERROR line holds the class words', async () => {
    vi.stubEnv('FAKE_MODE', 'logged_in');
    const { inspectMedia, downloadMedia } = await import('./downloadYTV.js');
    const hint = 'The source requires an account. For Vimeo, a player.vimeo.com/video/<id> URL or the page that embeds the video may work.';

    const inspected = await inspectMedia('http://127.0.0.1:9/video');
    expect(inspected).toMatchObject({ supported: false, reason: 'login_required', retryable: false, hint });
    expect(inspected.supported === false && inspected.message).toContain('only works when logged-in');

    const error = await downloadMedia('http://127.0.0.1:9/video').catch((e: unknown) => e);
    expect((error as Error).name).toBe('MediaDownloadError');
    expect((error as Error).message).toContain('only works when logged-in');
    expect((error as Error).message).toContain(`(${hint})`);
  }, 20_000);

  it('prints neither the query of the URL nor the proxy password when yt-dlp cannot start', async () => {
    vi.stubEnv('YTDLP_BIN_PATH', path.join(dir, 'missing', 'yt-dlp'));
    vi.spyOn(console, 'warn').mockImplementation(() => { });
    const downloadMedia = await loadDownloadMedia();

    const error = await downloadMedia('http://127.0.0.1:1/page.html?token=SECRETTOK').catch((e: unknown) => e);

    expect((error as Error).name).toBe('MediaDownloadError');
    const printed = inspect(error);
    expect(printed).not.toContain('SECRETTOK');
    expect(printed).not.toContain('PROXYPASS');
  }, 20_000);

  it('logs each failed download attempt in less than 1 KB when yt-dlp writes many warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
    const downloadMedia = await loadDownloadMedia();

    const error = await downloadMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ&token=SECRETTOK').catch((e: unknown) => e);

    expect((error as Error).name).toBe('MediaDownloadError');
    const attempts = warn.mock.calls.map((args) => args.join(' ')).filter((line) => line.includes('[download-complete]') && line.includes('attempt'));
    expect(attempts.length).toBeGreaterThan(0);
    for (const line of attempts) expect(Buffer.byteLength(line)).toBeLessThan(1024);
    expect(attempts.join('\n')).toContain('yt-dlp exited with code 1');
    expect(inspect(error)).not.toContain('SECRETTOK');
  }, 20_000);
});

describe('the yt-dlp call of a download', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-argv-'));
    // Answers the lookup without a duration, so no ffprobe runs. A download records its
    // argv, reports 50 % through the template it was given, and writes the output.
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('-O')) {
  process.stdout.write(JSON.stringify({ extractor_key: 'Youtube', id: 'dQw4w9WgXcQ' }) + '\\n');
  process.exit(0);
}
require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'argv.json'))}, JSON.stringify(args));
const values = { status: 'downloading', downloaded_bytes: 50, total_bytes: 100 };
const template = args[args.indexOf('--progress-template') + 1];
process.stdout.write('\\r' + template.replace(/%\\(progress\\.(\\w+)\\)s/g, (_, k) => values[k] ?? 'NA'));
require('fs').writeFileSync(args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'), 'video');
`, { mode: 0o755 });
    vi.stubEnv('YTDLP_BIN_PATH', fake);
    vi.stubEnv('YTDLP_PROXY', 'http://proxy.invalid:1');
    vi.stubEnv('YTDLP_AUTO_UPDATE', 'false');
    vi.stubEnv('DATA_DIR', path.join(dir, 'data'));
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives yt-dlp the format, remux, proxy and progress arguments, and reports its progress', async () => {
    vi.spyOn(helpers, 'findFFmpegBinary').mockReturnValue('/opt/ffmpeg');
    const count = vi.fn();
    const { downloadMedia } = await import('./downloadYTV.js');
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

    await downloadMedia(url, (_key, work) => work(count));

    const argv = JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8'));
    expect(argv).toEqual([
      '--proxy', 'http://proxy.invalid:1',
      '-o', path.join(dir, 'data', 'dQw4w9WgXcQ.%(ext)s'),
      '--merge-output-format', 'mp4', '--remux-video', 'mp4', '--no-playlist',
      '--ffmpeg-location', '/opt/ffmpeg',
      '--progress-template', helpers.PROGRESS_STRING,
      '-f', 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/bestvideo[height<=1080]+bestaudio/best',
      url,
    ]);
    expect(count).toHaveBeenCalledWith(50, 100);
  }, 20_000);
});

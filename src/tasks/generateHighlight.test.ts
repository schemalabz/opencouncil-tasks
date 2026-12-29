import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fetchFrom, startHangingApi, startTask } from '../lib/cancelFixtures.js';
import { generateHighlight, mergeConsecutiveSegments, bridgeUtteranceGaps } from './generateHighlight.js';

const media = vi.hoisted(() => ({ clipAudioPath: '', onClipCut: () => { } }));
vi.mock('./utils/mediaOperations.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./utils/mediaOperations.js')>(),
  downloadFile: async () => '/nonexistent/video.mp4',
  getVideoResolution: async () => ({ width: 1280, height: 720 }),
  getFileParts: async () => { media.onClipCut(); return media.clipAudioPath; },
}));

describe('mergeConsecutiveSegments', () => {
  it('returns empty array for no segments', () => {
    expect(mergeConsecutiveSegments([])).toEqual([]);
  });

  it('returns single segment unchanged', () => {
    const segments = [{ startTimestamp: 0, endTimestamp: 5 }];
    expect(mergeConsecutiveSegments(segments)).toEqual(segments);
  });

  it('merges consecutive segments (end === start)', () => {
    const segments = [
      { startTimestamp: 0, endTimestamp: 5 },
      { startTimestamp: 5, endTimestamp: 10 },
      { startTimestamp: 10, endTimestamp: 15 },
    ];
    expect(mergeConsecutiveSegments(segments)).toEqual([
      { startTimestamp: 0, endTimestamp: 15 },
    ]);
  });

  it('preserves gaps between non-consecutive segments', () => {
    const segments = [
      { startTimestamp: 0, endTimestamp: 5 },
      { startTimestamp: 8, endTimestamp: 12 },
    ];
    expect(mergeConsecutiveSegments(segments)).toEqual(segments);
  });

  it('handles mix of consecutive and gapped segments', () => {
    const segments = [
      { startTimestamp: 0, endTimestamp: 5 },
      { startTimestamp: 5, endTimestamp: 10 },
      { startTimestamp: 20, endTimestamp: 25 },
      { startTimestamp: 25, endTimestamp: 30 },
    ];
    expect(mergeConsecutiveSegments(segments)).toEqual([
      { startTimestamp: 0, endTimestamp: 10 },
      { startTimestamp: 20, endTimestamp: 30 },
    ]);
  });
});

describe('bridgeUtteranceGaps', () => {
  it('returns empty result for no utterances', () => {
    const result = bridgeUtteranceGaps([]);
    expect(result.segments).toEqual([]);
    expect(result.adjustedUtterances).toEqual([]);
  });

  it('bridges small gaps within threshold', () => {
    const utterances = [
      { utteranceId: '1', text: 'hello', startTimestamp: 0, endTimestamp: 3 },
      { utteranceId: '2', text: 'world', startTimestamp: 4, endTimestamp: 7 },
    ];
    const result = bridgeUtteranceGaps(utterances, 2.0);

    // First utterance should be extended to meet the second
    expect(result.adjustedUtterances[0].endTimestamp).toBe(4);
  });

  it('preserves gaps larger than threshold', () => {
    const utterances = [
      { utteranceId: '1', text: 'hello', startTimestamp: 0, endTimestamp: 3 },
      { utteranceId: '2', text: 'world', startTimestamp: 10, endTimestamp: 13 },
    ];
    const result = bridgeUtteranceGaps(utterances, 2.0);

    // First utterance should NOT be extended (gap = 7s > 2s threshold)
    expect(result.adjustedUtterances[0].endTimestamp).toBe(3);
    expect(result.segments.length).toBe(2);
  });

  it('merges resulting consecutive segments', () => {
    const utterances = [
      { utteranceId: '1', text: 'a', startTimestamp: 0, endTimestamp: 3 },
      { utteranceId: '2', text: 'b', startTimestamp: 4, endTimestamp: 7 },
      { utteranceId: '3', text: 'c', startTimestamp: 8, endTimestamp: 11 },
    ];
    // Gaps are 1s each, both within 2s threshold → bridging creates consecutive segments → merged
    const result = bridgeUtteranceGaps(utterances, 2.0);
    expect(result.segments.length).toBe(1);
    expect(result.segments[0].startTimestamp).toBe(0);
    expect(result.segments[0].endTimestamp).toBe(11);
  });
});

describe('generateHighlight', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ends at once when it is cancelled during the alignment, and does not interpolate', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => { });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
    vi.stubEnv('ELEVENLABS_API_KEY', 'test-key');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'highlight-cancel-'));
    media.clipAudioPath = path.join(dir, 'clip.mp3');
    fs.writeFileSync(media.clipAudioPath, 'audio');
    const api = await startHangingApi();
    try {
      const task = startTask(generateHighlight, {
        callbackUrl: 'http://callback.invalid',
        media: { type: 'video', videoUrl: 'https://video.invalid/video.mp4' },
        parts: [{ id: 'h1', utterances: [{ utteranceId: 'u1', startTimestamp: 0, endTimestamp: 2, text: 'Καλημέρα σας' }] }],
        render: { includeCaptions: true },
      }, fetchFrom(api.url));
      await vi.waitFor(() => expect(api.seen).toHaveLength(1));

      const last = await task.cancel();

      expect(last).toMatchObject({ status: 'cancelled' });
      expect(last).not.toHaveProperty('error');
      expect(warn).not.toHaveBeenCalled();
      expect(api.seen).toHaveLength(1);
      expect(fs.existsSync(media.clipAudioPath)).toBe(false);
    } finally {
      await api.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('the temporary files of the captions', () => {
    let dataDir: string;
    const request = {
      callbackUrl: 'http://callback.invalid',
      media: { type: 'video' as const, videoUrl: 'https://video.invalid/video.mp4' },
      parts: [{ id: 'h1', utterances: [{ utteranceId: 'u1', startTimestamp: 0, endTimestamp: 2, text: 'Καλημέρα σας' }] }],
      render: { includeCaptions: true },
    };
    // The data directory is read when a module loads
    const load = async () => ({
      ...(await import('./generateHighlight.js')),
      ...(await import('../lib/cancelFixtures.js')),
    });
    const captionsFiles = () => fs.readdirSync(dataDir).filter(name => name.endsWith('.ass'));

    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => { });
      vi.spyOn(console, 'warn').mockImplementation(() => { });
      vi.spyOn(console, 'error').mockImplementation(() => { });
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'highlight-files-'));
      vi.stubEnv('DATA_DIR', dataDir);
      vi.stubEnv('ELEVENLABS_API_KEY', 'test-key');
      media.clipAudioPath = path.join(dataDir, 'clip.mp3');
      fs.writeFileSync(media.clipAudioPath, 'audio');
      vi.resetModules();
    });

    afterEach(() => {
      media.onClipCut = () => { };
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('leaves no captions file and no clip when it is cancelled while the captions file is written', async () => {
      const { generateHighlight, startTask } = await load();
      const writeFile = fs.promises.writeFile;
      let ended: Promise<any> | undefined;
      const task = startTask(generateHighlight, request, async (init) =>
        // Only the alignment is a POST: the font and the video are not found
        init?.method === 'POST' ? Response.json({ words: [] }) : new Response(null, { status: 404 }));
      vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
        await writeFile(...args);
        if (/captions-.*\.ass$/.test(String(args[0]))) ended = task.cancel(5_000);
      });
      await task.completion;

      expect(await ended).toMatchObject({ status: 'cancelled' });
      expect(fs.readdirSync(dataDir)).toEqual(['fonts']);
    });

    it('leaves no audio clip when it is cancelled while the clip is cut', async () => {
      const { generateHighlight, startTask } = await load();
      let ended: Promise<any> | undefined;
      const task = startTask(generateHighlight, request);
      media.onClipCut = () => { ended = task.cancel(5_000); };
      await task.completion;

      expect(await ended).toMatchObject({ status: 'cancelled' });
      expect(fs.readdirSync(dataDir)).toEqual([]);
    });

    it('keeps the captions file after a failure that is not a cancel', async () => {
      const { generateHighlight, startTask } = await load();
      const task = startTask(generateHighlight, request, async (init) =>
        init?.method === 'POST' ? Response.json({ words: [] }) : new Response(null, { status: 404 }));
      await task.completion;

      expect(task.lastCallback()).toMatchObject({ status: 'error' });
      expect(captionsFiles()).toHaveLength(1);
      expect(fs.existsSync(media.clipAudioPath)).toBe(false);
    });
  });
});

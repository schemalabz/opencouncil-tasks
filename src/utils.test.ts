import { describe, it, expect, afterEach, vi } from 'vitest';
import { IdCompressor, validateUrl, validateCallbackUrl, validateYoutubeUrl, formatTime, generateSubjectUUID, isLocalStorage, taskStatusIdFromUrl } from './utils.js';

describe('validateCallbackUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts any http(s) host when no allowlist is set', () => {
    vi.stubEnv('CALLBACK_HOSTS_ALLOWED', '');
    expect(validateCallbackUrl('https://anything.example/api/x?token=1')).toBe(true);
    expect(validateCallbackUrl('ftp://anything.example/api/x')).toBe(false);
    expect(validateCallbackUrl(undefined)).toBe(false);
  });

  it('accepts only the listed hosts when the allowlist is set', () => {
    vi.stubEnv('CALLBACK_HOSTS_ALLOWED', 'opencouncil.gr, pr-5.opencouncil.dev');
    expect(validateCallbackUrl('https://opencouncil.gr/api/cities/a/meetings/b/taskStatuses/c?token=t')).toBe(true);
    expect(validateCallbackUrl('https://PR-5.opencouncil.dev/api/x')).toBe(true);
    expect(validateCallbackUrl('https://evil.example/api/x')).toBe(false);
    expect(validateCallbackUrl('http://localhost:3000/api/x')).toBe(false);
    expect(validateCallbackUrl('https://opencouncil.gr.evil.example/api/x')).toBe(false);
  });

  it('matches every subdomain of a wildcard entry', () => {
    vi.stubEnv('CALLBACK_HOSTS_ALLOWED', 'opencouncil.gr,*.opencouncil.dev');
    expect(validateCallbackUrl('https://pr-912.opencouncil.dev/api/x')).toBe(true);
    expect(validateCallbackUrl('https://opencouncil.dev/api/x')).toBe(false);
    expect(validateCallbackUrl('https://pr-912.opencouncil.dev.evil.example/api/x')).toBe(false);
    expect(validateCallbackUrl('https://notopencouncil.dev/api/x')).toBe(false);
  });
});

describe('isLocalStorage', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { endpoint: 'http://localhost:9100', local: true },
    { endpoint: 'https://fra1.digitaloceanspaces.com', local: false },
    { endpoint: undefined, local: false },
  ])('is $local for the endpoint $endpoint', ({ endpoint, local }) => {
    vi.stubEnv('DO_SPACES_ENDPOINT', endpoint);
    expect(isLocalStorage()).toBe(local);
  });
});

describe('IdCompressor', () => {
  it('round-trips: add → getShort → getLong', () => {
    const c = new IdCompressor();
    const longId = 'abc-123-very-long-identifier';
    const shortId = c.addLongId(longId);

    expect(shortId).toHaveLength(8);
    expect(c.getShortId(longId)).toBe(shortId);
    expect(c.getLongId(shortId)).toBe(longId);
  });

  it('returns the same short ID when adding the same long ID twice', () => {
    const c = new IdCompressor();
    const longId = 'duplicate-test';
    const first = c.addLongId(longId);
    const second = c.addLongId(longId);

    expect(first).toBe(second);
  });

  it('generates distinct short IDs for distinct long IDs', () => {
    const c = new IdCompressor();
    const ids = Array.from({ length: 50 }, (_, i) => c.addLongId(`id-${i}`));
    const unique = new Set(ids);

    expect(unique.size).toBe(50);
  });

  // Short IDs appear in summarize's prompts; random ones made every prompt unique, so no
  // run could be replayed or served from the response cache.
  it('gives the same long IDs the same short IDs in every compressor', () => {
    const ids = ['seg-1', 'utt-2', 'subject-3'];
    const a = new IdCompressor(); const b = new IdCompressor();
    expect(ids.map(id => a.addLongId(id))).toEqual(ids.map(id => b.addLongId(id)));
    expect(a.addLongId('seg-1')).toMatch(/^[a-z0-9]{8}$/);
  });

});

describe('validateUrl', () => {
  it.each([
    'https://example.com',
    'http://example.com/path',
    'https://sub.domain.co.uk/foo/bar',
    'http://localhost:3000',
    'http://localhost:3000/api/v1',
    // Callback URLs carry an authentication token as a query parameter
    'https://opencouncil.gr/api/cities/athens/meetings/jul29_2_2026/taskStatuses/cmt6zi5s1000x?token=6f1b2c3d4e5f6071',
    'http://localhost:3000/api/callback?token=abc&retry=1',
  ])('accepts valid URL: %s', (url) => {
    expect(validateUrl(url)).toBe(true);
  });

  it.each([
    '',
    'not-a-url',
    'ftp://example.com',
    'https://',
  ])('rejects invalid URL: %s', (url) => {
    expect(validateUrl(url)).toBe(false);
  });
});

describe('validateYoutubeUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=abc123',
    'https://youtube.com/watch?v=abc123',
    'https://youtu.be/abc123',
    'http://www.youtube.com/embed/abc123',
  ])('accepts valid YouTube URL: %s', (url) => {
    expect(validateYoutubeUrl(url)).toBe(true);
  });

  it.each([
    'https://vimeo.com/123',
    'https://example.com',
    '',
  ])('rejects non-YouTube URL: %s', (url) => {
    expect(validateYoutubeUrl(url)).toBe(false);
  });
});

describe('formatTime', () => {
  it('formats 0 seconds', () => {
    expect(formatTime(0)).toBe('00:00:00');
  });

  it('formats sub-minute values', () => {
    expect(formatTime(45)).toBe('00:00:45');
  });

  it('formats minutes and seconds', () => {
    expect(formatTime(125)).toBe('00:02:05');
  });

  it('formats multi-hour values', () => {
    expect(formatTime(7384)).toBe('02:03:04');
  });

  it('truncates fractional seconds', () => {
    expect(formatTime(61.9)).toBe('00:01:01');
  });
});

// ===========================================================================
// generateSubjectUUID — Deterministic hash-based ID for subjects
//
// Generates a stable SHA-256 hash from subject properties so the same
// subject always gets the same ID, regardless of when or where it's
// processed. The hash inputs are: name + description + agendaItemIndex.
// This means renaming a subject or changing its description will change
// its ID — which is intentional, as it's a different subject at that point.
// ===========================================================================

describe('generateSubjectUUID', () => {

  it('produces a 64-character hex string by default (full SHA-256)', () => {
    const uuid = generateSubjectUUID({ name: 'Test', description: 'Desc' });

    expect(uuid).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic — same inputs always produce same hash', () => {
    const subject = { name: 'Budget', description: 'Annual budget review', agendaItemIndex: 1 };

    const first = generateSubjectUUID(subject);
    const second = generateSubjectUUID(subject);

    expect(first).toBe(second);
  });

  it('truncates to requested length', () => {
    const full = generateSubjectUUID({ name: 'Test', description: 'Desc' });
    const truncated = generateSubjectUUID({ name: 'Test', description: 'Desc' }, 36);

    expect(truncated).toHaveLength(36);
    expect(full.startsWith(truncated)).toBe(true);
  });

  it('includes agendaItemIndex in the hash — different index means different ID', () => {
    const base = { name: 'Same name', description: 'Same desc' };

    const withIndex1 = generateSubjectUUID({ ...base, agendaItemIndex: 1 });
    const withIndex2 = generateSubjectUUID({ ...base, agendaItemIndex: 2 });

    expect(withIndex1).not.toBe(withIndex2);
  });

  it('uses "NO_AGENDA" as fallback when agendaItemIndex is undefined', () => {
    const withUndefined = generateSubjectUUID({ name: 'X', description: 'Y' });
    const withNoAgenda = generateSubjectUUID({ name: 'X', description: 'Y', agendaItemIndex: undefined });

    expect(withUndefined).toBe(withNoAgenda);
  });

  it('handles special string values for agendaItemIndex', () => {
    const base = { name: 'Topic', description: 'Desc' };

    const beforeAgenda = generateSubjectUUID({ ...base, agendaItemIndex: 'BEFORE_AGENDA' });
    const outOfAgenda = generateSubjectUUID({ ...base, agendaItemIndex: 'OUT_OF_AGENDA' });

    expect(beforeAgenda).not.toBe(outOfAgenda);
  });

  it('is sensitive to name changes', () => {
    const a = generateSubjectUUID({ name: 'Roads', description: 'Same' });
    const b = generateSubjectUUID({ name: 'Schools', description: 'Same' });

    expect(a).not.toBe(b);
  });

  it('is sensitive to description changes', () => {
    const a = generateSubjectUUID({ name: 'Same', description: 'Version 1' });
    const b = generateSubjectUUID({ name: 'Same', description: 'Version 2' });

    expect(a).not.toBe(b);
  });
});


describe('taskStatusIdFromUrl', () => {
  it.each([
    ['a plain callback URL', 'https://opencouncil.gr/api/cities/athens/meetings/may18_3_2026/taskStatuses/clx123', 'clx123'],
    ['a callback URL with a token', 'https://opencouncil.gr/api/cities/athens/meetings/may18_3_2026/taskStatuses/clx123?token=abc', 'clx123'],
  ])('reads the task status id from %s', (_label, url, expected) => {
    expect(taskStatusIdFromUrl(url)).toBe(expected);
  });

  it.each([
    ['an empty string', ''],
    ['a URL with no taskStatuses segment', 'http://localhost:3000/callback/cities/dev/meetings/observability-check'],
    ['a taskStatuses segment with no id', 'https://opencouncil.gr/api/cities/a/meetings/b/taskStatuses/'],
    ['a URL with segments after the id', 'https://opencouncil.gr/api/cities/a/meetings/b/taskStatuses/clx123/extra'],
    ['an id that would not survive a URL round-trip', 'https://opencouncil.gr/api/cities/a/meetings/b/taskStatuses/a%20b'],
  ])('returns null for %s', (_label, url) => {
    expect(taskStatusIdFromUrl(url)).toBeNull();
  });
});

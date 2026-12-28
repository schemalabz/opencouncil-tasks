import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { ChildProcessError, runChild } from '../../lib/childProcess.js';
import { parseMediaInfo, toSourceInfo, cacheKeyFor, classifyMediaError, mediaErrorMessage, MediaDownloadError, MediaHttpError, sanitizeMediaUrl, loggableUrl, ytDlpFailure, type MediaInfo } from './mediaSource.js';

// Real `yt-dlp -O MEDIA_INFO_TEMPLATE` output for the KEX TV page of Raseborg's 12.10.2026 council
const KEXTV = JSON.stringify({
  extractor_key: 'VimeoEvent', id: '1234971994', title: 'Fullmäktige', duration: 2392, live_status: 'was_live',
  release_timestamp: 1791817200, timestamp: null, uploader: 'KEXTV', channel: null,
  webpage_url: 'https://vimeo.com/event/6265464/embed?wmode=transparent#__youtubedl_smuggle=%7B%22referer%22%3A+%22https%3A%2F%2Fwww.kextv.fi%2F%22%7D',
  thumbnail: 'https://i.vimeocdn.com/video/2211103685-05be5ca1c0d9020fc89103b2823d401686fdd36b734c', chapters: null, direct: null,
});

const info = (over: Partial<MediaInfo>): MediaInfo => ({ extractor: 'Youtube', id: 'dQw4w9WgXcQ', direct: false, ...over });

describe('parseMediaInfo', () => {
  it('maps a looked-up page to source metadata, the start time from release_timestamp', () => {
    expect(parseMediaInfo(KEXTV)).toEqual({
      extractor: 'VimeoEvent',
      id: '1234971994',
      direct: false,
      title: 'Fullmäktige',
      durationSec: 2392,
      liveStatus: 'was_live',
      startedAt: '2026-10-12T15:00:00.000Z',
      uploader: 'KEXTV',
      // the referer yt-dlp smuggles in the fragment is not part of the page's address
      webpageUrl: 'https://vimeo.com/event/6265464/embed?wmode=transparent',
      thumbnailUrl: 'https://i.vimeocdn.com/video/2211103685-05be5ca1c0d9020fc89103b2823d401686fdd36b734c',
      chapters: undefined,
    });
  });

  it.each([
    ['Generic', 'SECRET', 'https://x.example/clip.mp4?sig=ab/SECRET', 'clip'],
    ['HTML5MediaEmbed', 'SECRET-1', 'https://x.example/a/my%20page?sig=ab/SECRET', 'my page'],
    ['Generic', 'SECRET', 'https://x.example/?sig=ab/SECRET', undefined],
    ['Generic', 'SECRET', undefined, undefined],
    ['Vimeo', '123456', 'https://vimeo.com/123456', '123456'],
    ['Moviepilot', 'abc?token=SECRET', 'https://m.example/abc', 'abc'],
  ])('names a %s source with the id %s and the page %s as %s', (extractor, id, webpageUrl, shown) => {
    expect(toSourceInfo(info({ extractor, id, webpageUrl })).id).toBe(shown);
  });

  it('keeps the name of a file that the server found without yt-dlp', () => {
    expect(toSourceInfo(info({ extractor: 'Generic', id: 'meeting.mp4', direct: true })).id).toBe('meeting.mp4');
  });

  it.each([
    ['Generic', 'SECRET', 'generic video #SECRET', undefined],
    ['HTML5MediaEmbed', '?token=SECRET', 'html5 video #?token=SECRET', undefined],
    ['Generic', 'direct', 'direct', 'direct'],
    ['Generic', 'page', 'What now? The council of 5 May', 'What now? The council of 5 May'],
    ['Moviepilot', 'abc?token=SECRET', 'moviepilot video #abc?token=SECRET', 'moviepilot video #abc'],
    ['Vimeo', '123456', 'Fullmäktige', 'Fullmäktige'],
  ])('gives a %s source with the id %s and the title %j the title %j', (extractor, id, title, shown) => {
    expect(toSourceInfo(info({ extractor, id, title })).title).toBe(shown);
  });

  it('leaves the id out of a message that quotes the output', () => {
    expect(() => parseMediaInfo('{"extractor_key": null, "id": "SECRET", "title": "generic video #SECRET"}')).toThrow('"title": "generic video #…"}');
    expect(() => parseMediaInfo('{"extractor_key": null, "id": "SECRET", "title": "Live"}'))
      .toThrow('yt-dlp media info lacks an extractor or id: {"extractor_key": null, "id": "…", "title": "Live"}');
    expect(() => parseMediaInfo('{"id": "SECRET", "title": "Li')).toThrow('yt-dlp printed unreadable media info: {"id": "…", "title": "Li');
  });

  it('marks a plain media file as direct, with nothing the file does not report', () => {
    const parsed = parseMediaInfo('{"extractor_key": "Generic", "id": "20261021_RMK__LXIII_CZ4_720", ' +
      '"title": "20261021_RMK__LXIII_CZ4_720", "duration": null, "live_status": null, "direct": true}');
    expect(parsed).toMatchObject({ extractor: 'Generic', direct: true, durationSec: undefined, liveStatus: undefined });
    expect(toSourceInfo(parsed).kind).toBe('file');
  });

  it('reads the last line when yt-dlp prints a warning first, and keeps chapters', () => {
    const parsed = parseMediaInfo('WARNING: falling back\n{"extractor_key": "Youtube", "id": "dQw4w9WgXcQ", ' +
      '"timestamp": 1700000000, "chapters": [{"title": "Item 1", "start_time": 0, "end_time": 95.5}]}');
    expect(parsed.startedAt).toBe('2023-11-14T22:13:20.000Z');
    expect(parsed.chapters).toEqual([{ title: 'Item 1', startSeconds: 0, endSeconds: 95.5 }]);
  });

  // yt-dlp exits 0 with no output on a page where it finds nothing (Kraków's RSS feed)
  it('reports no video as unsupported, a failure waiting cannot fix', () => {
    const err = (() => { try { parseMediaInfo(''); } catch (e) { return e; } })();
    expect(classifyMediaError(err)).toMatchObject({ reason: 'unsupported', permanent: true });
  });

  // A channel URL prints a line per entry, each with the channel's id as playlist_id; the
  // last line would be some arbitrary video of the channel.
  it.each([
    ['a channel entry', '{"extractor_key": "Youtube", "id": "cdPyuLr_rI0", "playlist_id": "UCBR8-60-B28hp2BmDPdntcQ"}'],
    ['several entries', '{"extractor_key": "Youtube", "id": "a"}\n{"extractor_key": "Youtube", "id": "b"}'],
  ])('refuses %s as a playlist rather than downloading one of its videos', (_case, stdout) => {
    const err = (() => { try { parseMediaInfo(stdout); } catch (e) { return e; } })();
    expect(classifyMediaError(err)).toMatchObject({ reason: 'playlist', permanent: true });
  });

  it('throws when the media info lacks an extractor or id', () => {
    expect(() => parseMediaInfo('{"title": "x"}')).toThrow(/lacks an extractor or id/);
  });

  it.each([
    ['lacks an id', '{"webpage_url": "https://vimeo.com/1/SECRETHASH?token=SECRETTOK"}'],
    ['is unreadable', '{"webpage_url": "https://vimeo.com/1/SECRETHASH?token=SECRETTOK"'],
  ])('cuts the URLs to their origin when the info %s', (_case, stdout) => {
    const err = (() => { try { parseMediaInfo(stdout); } catch (e) { return e; } })();
    expect((err as Error).message).toContain('https://vimeo.com');
    expect(inspect(err)).not.toContain('SECRET');
  });
});

describe('cacheKeyFor', () => {
  it('keeps the keys existing YouTube and Facebook media already carries', () => {
    expect(cacheKeyFor(info({}), 'https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(cacheKeyFor(info({ extractor: 'Facebook', id: '985543467438673' }), 'https://fb.watch/x')).toBe('fb-985543467438673');
  });

  it('prefixes other extractors, so ids from different sites cannot collide', () => {
    expect(cacheKeyFor(info({ extractor: 'VimeoEvent', id: '1234971994' }), 'https://www.kextv.fi/sv/programarkiv/524')).toMatch(/^vimeoevent-1234971994-[a-f0-9]{16}$/);
  });

  it('keeps only file-name-safe characters', () => {
    expect(cacheKeyFor(info({ extractor: 'Viidea', id: '../x y' }), 'https://edemokracija.viidea.com/x')).toMatch(/^viidea-___x_y-[a-f0-9]{16}$/);
  });

  it('keeps HTML5 videos on different pages out of each others cache', () => {
    const media = info({ extractor: 'HTML5MediaEmbed', id: 'index-1' });
    expect(cacheKeyFor(media, 'https://city-a.example/index')).not.toBe(cacheKeyFor(media, 'https://city-b.example/index'));
  });

  it('does not collide when unsafe ids normalize to the same filename', () => {
    expect(cacheKeyFor(info({ extractor: 'Viidea', id: 'a/b' }), 'https://example.org/x'))
      .not.toBe(cacheKeyFor(info({ extractor: 'Viidea', id: 'a_b' }), 'https://example.org/x'));
  });

  it('keys a Generic source by its URL: its id is a file or page name that repeats across sites', () => {
    const a = cacheKeyFor(info({ extractor: 'Generic', id: 'video', direct: true }), 'https://a.example/video.mp4');
    const b = cacheKeyFor(info({ extractor: 'Generic', id: 'video', direct: true }), 'https://b.example/video.mp4');
    expect(a).toMatch(/^url-[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    expect(cacheKeyFor(info({ extractor: 'Generic', id: 'video', direct: true }), 'https://a.example/video.mp4')).toBe(a);
  });
});

describe('classifyMediaError', () => {
  // Messages as yt-dlp 2026.10 prints them
  it.each([
    ['ERROR: Unsupported URL: https://www.krakow.pl/', 'unsupported'],
    ['Invalid YouTube video ID', 'unsupported'],
    ['ERROR: [vimeo:event] 6265464: Cannot download embed-only video without embedding URL. Please call yt-dlp with the URL of the page that embeds this video.', 'embed_only'],
    ['ERROR: [vimeo] 1234971994: The web client only works when logged-in. Use --cookies', 'login_required'],
    ['ERROR: [facebook] 985543467438673: This video is only available for registered users. Use --cookies for the authentication.', 'login_required'],
    ['ERROR: This format is DRM protected; Try selecting another format with --format', 'drm'],
    ['ERROR: [youtube] x: Video unavailable', 'unavailable'],
    ['ERROR: [generic] does-not-exist: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)', 'not_found'],
  ])('classifies %s as permanent: %s', (message, reason) => {
    expect(classifyMediaError(new Error(message))).toMatchObject({ reason, permanent: true });
  });

  // Transient conditions, including ones that read like a dead end, must stay retryable:
  // they clear once a post-live VOD finishes processing.
  it.each([
    'ERROR: [facebook] 985543467438673: The video is not available, Facebook said: "This content isn\'t available right now"',
    'ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you\'re not a bot',
    'ERROR: fragment 12 not found, unable to continue: HTTP Error 404: Not Found',
    'yt-dlp: HTTP Error 403',
  ])('keeps %s retryable', (message) => {
    expect(classifyMediaError(new Error(message))).toEqual({ reason: 'error', permanent: false });
  });

  it('tells the caller what URL to send instead of an embed-only video', () => {
    expect(classifyMediaError(new Error('Cannot download embed-only video')).hint).toMatch(/page that embeds it/);
  });
});

describe('mediaErrorMessage', () => {
  it('keeps the ERROR lines of an exec failure, without its argv and warnings', () => {
    const err = new Error('Command failed: yt-dlp -O ... https://vimeo.com/1\nWARNING: [vimeo] impersonation\n' +
      'ERROR: This format is DRM protected\nERROR: This format is DRM protected\n');
    expect(mediaErrorMessage(err)).toBe('ERROR: This format is DRM protected');
  });
});


describe('MediaDownloadError', () => {
  it('keeps the cause and exposes an actionable source refusal separately from prose', () => {
    const cause = new Error('ERROR: Cannot download embed-only video without embedding URL.');
    const error = new MediaDownloadError(cause);
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(cause.message);
    expect(error.mediaFailure).toEqual({
      reason: 'embed_only', retryable: false,
      hint: 'The video plays only where it is embedded: send the URL of the page that embeds it.',
    });
  });

  it('keeps the words that the server added to a clean message', () => {
    const message = 'Livestream VOD not downloadable — ERROR: [generic] Unable to download webpage: timed out. The recording likely had not finished processing at the source.';
    expect(new MediaDownloadError(new Error(message)).message).toBe(message);
  });

  it('can mark invalid inputs as nonretryable without treating transient failures that way', () => {
    expect(new MediaDownloadError(new Error('invalid input'), false).mediaFailure)
      .toEqual({ reason: 'error', retryable: false });
    expect(new MediaDownloadError(new Error('ERROR: HTTP Error 503')).mediaFailure)
      .toEqual({ reason: 'error', retryable: true });
    expect(new MediaDownloadError(new Error('socket disconnected')).mediaFailure)
      .toEqual({ reason: 'error', retryable: true });
  });
});


describe('direct HTTP failure classification', () => {
  it.each([404, 410])('marks HTTP %i as missing without classifying media-fragment errors by text', (status) => {
    expect(new MediaDownloadError(new MediaHttpError(status, 'https://example.org/video.mp4', 'Gone')).mediaFailure)
      .toEqual({ reason: 'not_found', retryable: false });
  });
  it('keeps temporary HTTP failures recoverable for agents', () => {
    expect(new MediaDownloadError(new MediaHttpError(503, 'https://example.org/video.mp4', 'Unavailable')).mediaFailure)
      .toEqual({ reason: 'error', retryable: true });
  });
});


describe('media URL redaction', () => {
  it('removes access credentials but keeps public video identifiers', () => {
    expect(sanitizeMediaUrl('https://user:password@www.youtube.com/watch?v=dQw4w9WgXcQ&t=12&access_token=secret&api_key=private&X-Amz-Signature=private#token'))
      .toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12');
    expect(sanitizeMediaUrl('https://vimeo.com/123?h=unlisted-secret')).toBe('https://vimeo.com/123');
  });
  it('sanitizes source URLs before exposing metadata to callers', () => {
    const source = toSourceInfo(info({
      webpageUrl: 'https://city.example/watch?id=123&token=secret',
      thumbnailUrl: 'https://cdn.example/image.jpg?sig=secret',
    }));
    expect(source.webpageUrl).toBe('https://city.example/watch?id=123');
    expect(source.thumbnailUrl).toBe('https://cdn.example/image.jpg');
  });
  it('keeps only the origin of URLs mentioned in failure prose', () => {
    const message = mediaErrorMessage(new Error('ERROR: Download https://user:password@cdn.example/private-name.mp4?token=secret failed'));
    expect(message).toBe('ERROR: Download https://cdn.example failed');
  });
});

describe('loggableUrl', () => {
  it.each([
    ['https://vimeo.com/123456/SECRETHASH', 'https://vimeo.com'],
    ['https://vimeo.com/123456?h=SECRETHASH', 'https://vimeo.com'],
    ['https://player.vimeo.com/video/123456?h=SECRETHASH&badge=0', 'https://player.vimeo.com'],
    ['https://bucket.example.com/v.mp4?X-Amz-Signature=abc123SECRET&X-Amz-Credential=KEY', 'https://bucket.example.com'],
    ['https://media.example.org/v.mp4?unlistedkey=SECRETQ&t=5', 'https://media.example.org'],
    ['https://user:SECRETPW@media.example.org/v.mp4?token=SECRETTOK&t=5', 'https://media.example.org'],
    ['http://media.example.org:8080/v.mp4#SECRETFRAG', 'http://media.example.org:8080'],
    ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com'],
    ['rtmp://user:SECRETPW@live.example.org/app', '<url>'],
    ['/data/media/abc.mp4', '/data/media/abc.mp4'],
  ])('shows %s as %s', (input, shown) => {
    expect(loggableUrl(input)).toBe(shown);
  });

  it('hides the access hash of an unlisted Vimeo video in both forms', () => {
    for (const url of ['https://vimeo.com/123456/SECRETHASH', 'https://vimeo.com/123456?h=SECRETHASH']) {
      expect(loggableUrl(url)).not.toContain('SECRETHASH');
    }
  });

  it('does not change the API representation or the URL that the downloader receives', () => {
    const transferUrl = 'https://vimeo.com/123456/SECRETHASH?h=SECRETHASH';
    expect(loggableUrl(transferUrl)).toBe('https://vimeo.com');
    expect(sanitizeMediaUrl(transferUrl)).toBe('https://vimeo.com/123456/SECRETHASH');
  });

  it('keeps credentials out of the MediaHttpError message', () => {
    const err = new MediaHttpError(403, 'https://vimeo.com/123456/SECRETHASH?X-Amz-Signature=SECRETSIG', 'Forbidden');
    expect(err.message).not.toContain('SECRETSIG');
    expect(err.message).not.toContain('SECRETHASH');
    expect(err.message).toBe('HTTP error getting https://vimeo.com: status: 403 Forbidden');
  });
});

describe('ytDlpFailure', () => {
  const failureOf = (call: Promise<unknown>): Promise<Error> =>
    call.then(() => { throw new Error('the call succeeded'); }, (e: Error) => e);
  const PROXY = 'http://user:PROXYPASS@127.0.0.2:1';
  const URL_WITH_QUERY = 'http://127.0.0.1:1/page.html?token=SECRETTOK';
  const exited = (stderr: string, code = 1) => new ChildProcessError('yt-dlp', code, null, false, '', stderr);
  beforeEach(() => { vi.stubEnv('YTDLP_PROXY', PROXY); });
  afterEach(() => { vi.unstubAllEnvs(); });
  // No cause, stderr, stdout or spawnargs.
  const expectNoRawFields = (err: Error) => {
    expect(err.cause).toBeUndefined();
    expect(Object.keys(err)).toEqual([]);
  };

  it('keeps the ERROR lines of a failed call, and classifies it as the raw error is classified', async () => {
    const script = `process.stderr.write('[debug] ' + process.argv.slice(1).join(' ') + '\\nERROR: Unsupported URL: ${URL_WITH_QUERY}\\n'); process.exit(1)`;
    const raw = await failureOf(runChild(process.execPath, ['-e', script, '--', '--proxy', PROXY, URL_WITH_QUERY], { env: process.env }));

    const failure = ytDlpFailure(raw);

    expect(failure.message).toBe('ERROR: Unsupported URL: http://127.0.0.1:1');
    expect(classifyMediaError(failure)).toEqual(classifyMediaError(raw));
    expect(mediaErrorMessage(failure)).toBe(mediaErrorMessage(raw));
    expectNoRawFields(failure);
    expect(inspect(failure)).not.toMatch(/SECRETTOK|PROXYPASS/);
  });

  // yt-dlp makes an id from the last part of a link that it has no reader for: the text after the last
  // slash, decoded, with the query and the fragment. The id can look like anything, a reason included.
  const NO_FORMATS = 'No video formats found';
  it.each([
    'SECRET', '*~hmac=SECRET', 'stream?token=SECRET', 'live#token=SECRET', 'live;token=SECRET', 'my video?token=SE: CRET', 'live?token=ab\nSECRET',
    'login?SECRET', 'login;t=SECRET', 'Login-SECRET', 'Error SECRET', 'The SECRET', 'Unable to SECRET', 'a: Invalid SECRET', 'x\nabc: SECRET', '[generic] SECRET', "SECRET' is not",
  ])('shows nothing of the id %j', (id) => {
    for (const tag of ['generic', 'html5']) {
      const failure = ytDlpFailure(exited(`ERROR: [${tag}] ${id}: ${NO_FORMATS}!; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the template`));
      expect(failure.message).not.toMatch(/SECRET|CRET/);
      expect(failure.message).toContain(`ERROR: [${tag}] `);
      expect(failure.message).toContain(NO_FORMATS);
    }
    expect(mediaErrorMessage(new Error(`ERROR: [generic] ${id}: ${NO_FORMATS}!`))).not.toMatch(/SECRET|CRET/);
    expect(ytDlpFailure(exited(`[info] ${id}: Downloading 1 format(s): 0`)).message).not.toMatch(/SECRET|CRET/);
  });

  it.each([
    ['ERROR: [generic] SECRET: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)', 'ERROR: [generic] Unable to download webpage: HTTP Error 404: Not Found'],
    ['ERROR: [generic] Unable to download webpage: HTTP Error 410: SECRET', 'ERROR: [generic] Unable to download webpage: HTTP Error 410: Gone'],
    ['ERROR: [generic] SECRET: Unable to download webpage: [Errno 111] Connection refused (caused by TransportError(1))', 'ERROR: [generic] Unable to download webpage: Connection refused'],
    ['ERROR: [html5] SECRET-1: This video is DRM protected', 'ERROR: [html5] This video is DRM protected'],
    ['ERROR: [generic] SECRET: This video is only available for registered users', 'ERROR: [generic] only available for registered users'],
    ['ERROR: [generic] SECRET: Words that nobody knows', 'ERROR: [generic] reason not shown'],
    ["ERROR: [generic] SECRET: Unable to download webpage: ('Unable to connect to proxy', OSError('Tunnel connection failed: 407 SECRET'))", 'ERROR: [generic] Unable to download webpage: Unable to connect to proxy: Tunnel connection failed: 407'],
    ["ERROR: [generic] '/page?token=SECRET' is not a valid URL", 'ERROR: [generic] is not a valid URL'],
  ])('keeps the reason that it knows of %j', (stderr, shown) => {
    const failure = ytDlpFailure(exited(stderr));
    expect(failure.message).toBe(shown);
    // The server cleans a message up to three times
    expect(mediaErrorMessage(new Error(mediaErrorMessage(failure)))).toBe(shown);
    expect(classifyMediaError(failure)).toEqual(classifyMediaError(new Error(stderr)));
  });

  it.each([
    ['ERROR: [vimeo] 123456: The web client only works when logged-in'],
    ['ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video has been removed'],
    ['ERROR: [facebook] 1234: The video is not available, Facebook said: Login first'],
    ['ERROR: [moviepilot] abc?SECRET: Unable to extract title', 'ERROR: [moviepilot] abc: Unable to extract title'],
    ['ERROR: [moviepilot] a[b?SECRET: Unable to extract title', 'ERROR: [moviepilot] a[b: Unable to extract title'],
    ["ERROR: Unsupported URL: https://x.example/page?title=O'Brien&token=SECRET", 'ERROR: Unsupported URL: https://x.example'],
    ['ERROR: [moviepilot] abc?token=SECRET: Unable to extract title', 'ERROR: [moviepilot] abc: Unable to extract title'],
  ])('keeps the id and the words of another reader, and not a query: %s', (line, shown = line) => {
    expect(ytDlpFailure(exited(line)).message).toBe(shown);
  });

  // The words of yt-dlp for a proxy that it cannot reach, through its two network libraries
  const unreachable = (reader: string, host: string, port: number) => [
    `ERROR: [${reader}] Unable to download webpage: ('Unable to connect to proxy', NameResolutionError("HTTPConnection(host='${host}', port=${port}): Failed to resolve '${host}' ([Errno -2] Name or service not known)")) (caused by ProxyError('(\\'Unable to connect to proxy\\', NameResolutionError("HTTPConnection(host=\\'${host}\\', port=${port}): Failed to resolve \\'${host}\\' ([Errno -2] Name or service not known)"))'))`,
    `ERROR: [${reader}] 123456: Unable to download webpage: Failed to perform, curl: (5) Could not resolve proxy: ${host}. See https://curl.se/libcurl/c/libcurl-errors.html first`,
    `ERROR: [${reader}] 123456: Unable to download webpage: Failed to perform, curl: (7) Failed to connect to ${host} port ${port} after 0 ms: Could not connect to server`,
  ];
  it.each([
    ['http://user:PROXYPASS@proxyhost.invalid:1080', 'proxyhost.invalid'], ['user:PROXYPASS@proxyhost.invalid:1080', 'proxyhost.invalid'],
    ['socks5://user:PROXYPASS@127.0.0.3:1080', '127.0.0.3'], ['http://user:PROXYPASS@[fd00::7]:1080', 'fd00::7'], ['http://user:PROXYPASS@gateway:1080', 'gateway'],
  ])('hides the parts of the proxy address %s, and keeps what failed', (proxy, host) => {
    vi.stubEnv('YTDLP_PROXY', proxy);
    for (const reader of ['vimeo', 'generic']) {
      const raw = unreachable(reader, host, 1080);
      const [resolve, curlResolve, curlConnect] = raw.map(line => ytDlpFailure(exited(line)).message);
      for (const message of [resolve, curlResolve, curlConnect, ...raw.map(line => mediaErrorMessage(new Error(line)))]) {
        expect(message).not.toContain(host);
        expect(message).not.toMatch(/1080|PROXYPASS/);
      }
      expect(resolve).toMatch(/Unable to connect to proxy.*Failed to resolve/);
      expect(curlResolve).toContain('Could not resolve proxy');
      expect(curlConnect).toContain('Failed to connect');
      raw.forEach(line => expect(classifyMediaError(ytDlpFailure(exited(line)))).toEqual(classifyMediaError(new Error(line))));
    }
    expect(ytDlpFailure(exited(unreachable('vimeo', host, 1080)[2])).message).toContain('Failed to connect to <proxy> after 0 ms');
  });

  it('hides each proxy of the environment', () => {
    vi.stubEnv('HTTPS_PROXY', 'http://user:OTHERPASS@other.invalid:3128');
    expect(mediaErrorMessage(new Error('ERROR: [vimeo] 1: Failed to connect to other.invalid port 3128'))).toBe('ERROR: [vimeo] 1: Failed to connect to <proxy>');
  });

  it('keeps no path of a link to the host of the proxy', () => {
    vi.stubEnv('YTDLP_PROXY', 'http://user:PROXYPASS@proxyhost.invalid:1080');
    expect(mediaErrorMessage(new Error('ERROR: Unsupported URL: http://proxyhost.invalid:1080/a/SECRET?x=SECRET'))).toMatch(/^ERROR: Unsupported URL: (http:\/\/)?<proxy>$/);
  });

  it.each(['', 'not a url at all', 'http://proxy:1080', 'http://video:1080'])('leaves the words of a message alone with the proxy setting %j', (proxy) => {
    vi.stubEnv('YTDLP_PROXY', proxy);
    vi.stubEnv('HTTP_PROXY', ''); vi.stubEnv('HTTPS_PROXY', '');
    const line = 'ERROR: [youtube] abc: This video: Unable to connect to proxy: Connection refused';
    expect(mediaErrorMessage(new Error(line))).toBe(line);
  });

  it.each(['[generic] x '.repeat(20_000), 'a'.repeat(1_000_000), '[generic] ' + 'a: '.repeat(60_000), '[vimeo] ' + 'a@'.repeat(200_000), '[a] '.repeat(50_000), '[a] b[c? '.repeat(20_000)])('cleans a long hostile output in a short time (case %#)', (output) => {
    vi.stubEnv('YTDLP_PROXY', 'http://user:PROXYPASS@proxyhost.invalid:1080');
    const start = performance.now();
    ytDlpFailure(exited(output));
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('keeps a question mark that is not part of an id', () => {
    const line = 'ERROR: [youtube] dQw4w9WgXcQ: Is this private? Sign in: see the FAQ';
    expect(ytDlpFailure(exited(line)).message).toBe(line);
  });

  it('names the time limit when the call runs out of time', async () => {
    const raw = await failureOf(runChild(process.execPath, ['-e', 'setTimeout(() => { }, 10_000)', '--', URL_WITH_QUERY], { env: process.env, timeoutMs: 200 }));

    const failure = ytDlpFailure(raw, { timeoutMs: 200 });

    expect(failure.message).toBe('yt-dlp did not finish within its time limit of 0.2s');
    expect(inspect(failure)).not.toContain('SECRETTOK');
  });

  it('names the code of a start failure, without the argv that holds the proxy', async () => {
    const raw = await failureOf(runChild('/nonexistent/yt-dlp', ['--proxy', PROXY, URL_WITH_QUERY], { env: process.env }));
    expect(inspect(raw)).toContain('PROXYPASS');

    const failure = ytDlpFailure(raw);

    expect(failure.message).toBe('yt-dlp could not start (ENOENT)');
    expectNoRawFields(failure);
    expect(inspect(failure)).not.toMatch(/SECRETTOK|PROXYPASS/);
  });

  it('names the code when the binary is not executable', async () => {
    const raw = await failureOf(runChild(import.meta.filename, [], { env: process.env }));
    expect(ytDlpFailure(raw).message).toBe('yt-dlp could not start (EACCES)');
  });

  it('names the exit code, with the output when there is any', () => {
    expect(ytDlpFailure(exited(`WARNING: a\nretrying ${URL_WITH_QUERY}\n`, 2)).message)
      .toBe('yt-dlp exited with code 2: WARNING: a\nretrying http://127.0.0.1:1');
    expect(ytDlpFailure(exited('', 2)).message).toBe('yt-dlp exited with code 2');
  });

  it('names the signal that stopped the process', () => {
    const progress = Array.from({ length: 40 }, (_, i) => `[download]  ${i}.0% of ~ 1.00GiB at 2.00MiB/s ETA 05:00 (frag ${i}/100)`).join('\n');
    const failure = ytDlpFailure(new ChildProcessError('yt-dlp', null, 'SIGKILL', false, '', `${progress}\n`));

    expect(failure.message).toMatch(/^yt-dlp stopped by SIGKILL: …/);
    expect(failure.message).toMatch(/\(frag 39\/100\)$/);
    expect(failure.message.length).toBeLessThanOrEqual(600);
  });

  it('keeps an error that is not of a process, without the proxy and the URL path', async () => {
    // spawn refuses a null byte with an error that quotes the argument
    const raw = await failureOf(runChild(process.execPath, [`${PROXY} ${URL_WITH_QUERY}\0`], { env: process.env }));
    expect(raw.message).toContain('PROXYPASS');

    const failure = ytDlpFailure(raw);

    expect(failure.message).toContain('must be a string without null bytes');
    expect(inspect(failure)).not.toMatch(/SECRETTOK|PROXYPASS/);
  });

  it('keeps a short tail of the output when there is no ERROR line', () => {
    const stderr = Array.from({ length: 2000 }, (_, i) => `WARNING: warning ${i} for ${URL_WITH_QUERY}`).join('\n');
    const failure = ytDlpFailure(exited(stderr));

    expect(failure.message).toMatch(/^yt-dlp exited with code 1: …/);
    expect(failure.message).toMatch(/warning 1999 for http:\/\/127\.0\.0\.1:1$/);
    expect(failure.message.length).toBeLessThanOrEqual(600);
    expect(failure.message).not.toContain('SECRETTOK');
  });

  it('keeps a long first ERROR line whole and caps the rest of the message', () => {
    const first = `ERROR: [vimeo] 1: Unable to download webpage: ${'x'.repeat(900)}`;
    const others = Array.from({ length: 50 }, (_, i) => `ERROR: another failure ${i}`);

    expect(ytDlpFailure(exited([first, ...others].join('\n'))).message).toBe(`${first}…`);

    const capped = ytDlpFailure(exited(['ERROR: first', ...others].join('\n'))).message;
    expect(capped).toMatch(/^ERROR: first\nERROR: another failure 0\n/);
    expect(capped.length).toBeLessThanOrEqual(600);
  });

  it('replaces the proxy before it cuts the URLs', () => {
    const failure = ytDlpFailure(exited(`ERROR: Unable to connect to proxy ${PROXY}`));
    expect(failure.message).toBe('ERROR: Unable to connect to proxy <proxy>');
  });

  describe('classifies the converted error as the whole stderr is classified', () => {
    // The message of a ChildProcessError holds only the last 500 chars
    const classOf = (stderr: string) => classifyMediaError(new Error(stderr));

    it('reads the ERROR lines', () => {
      const stderr = 'ERROR: [youtube] x: Video unavailable\nERROR: postprocessing failed\n';
      const failure = ytDlpFailure(exited(stderr));

      expect(classifyMediaError(failure)).toEqual(classOf(stderr));
      expect(failure.message).toBe('ERROR: [youtube] x: Video unavailable\nERROR: postprocessing failed');
    });

    it('keeps a permanent pattern that the tail of a text with no ERROR line would cut off', () => {
      const output = '[facebook] 985543467438673: This video is only available for registered users. ' +
        'Use --cookies for the authentication. ' + 'Retrying the request. '.repeat(14);
      expect(output.length).toBeGreaterThan(300);
      const failure = ytDlpFailure(exited(output));

      expect(classifyMediaError(failure)).toEqual(classOf(output));
      expect(classifyMediaError(failure).reason).toBe('login_required');
      expect(failure.message.length).toBeLessThanOrEqual(600);
    });

    it('keeps a permanent pattern in an ERROR line past the cap', () => {
      const lines = Array.from({ length: 40 }, (_, i) => `ERROR: [vimeo] fragment ${i} not available, retrying later`);
      lines.push('ERROR: [vimeo] 1234971994: The web client only works when logged-in. Use --cookies');
      const failure = ytDlpFailure(exited(lines.join('\n')));

      expect(classifyMediaError(failure)).toEqual(classOf(lines.join('\n')));
      expect(failure.message.startsWith(lines[0])).toBe(true);
      expect(failure.message.length).toBeLessThanOrEqual(600);
    });

    it('keeps the class through mediaErrorMessage when a long later ERROR line holds it', () => {
      const stderr = [
        `ERROR: [generic] Unable to extract something: ${'x'.repeat(450)}`,
        `ERROR: [vimeo] 123: ${'y'.repeat(120)} This video only works when logged-in. Use --cookies-from-browser ...`,
      ].join('\n');
      const failure = ytDlpFailure(exited(stderr));

      expect(classifyMediaError(new Error(mediaErrorMessage(failure))).reason).toBe('login_required');
      expect(classifyMediaError(new Error(mediaErrorMessage(failure)))).toEqual(classOf(stderr));
      expect(new MediaDownloadError(failure).message).toContain('only works when logged-in');
      expect(mediaErrorMessage(failure)).toBe(failure.message);

      // MediaSource.lookup joins the hint to the last line of the message.
      const { hint } = classifyMediaError(failure);
      failure.message = `${mediaErrorMessage(failure)} (${hint})`;
      expect(new MediaDownloadError(failure).message).toContain(`only works when logged-in`);
      expect(new MediaDownloadError(failure).message).toContain(`(${hint})`);
    });

    it('reads an ERROR line that more than 500 chars follow', () => {
      const failure = ytDlpFailure(exited(`ERROR: [youtube] x: Private video\n${'WARNING: cleaning up\n'.repeat(50)}`));

      expect(failure.message).toBe('ERROR: [youtube] x: Private video');
      expect(classifyMediaError(failure)).toMatchObject({ reason: 'unavailable', permanent: true });
    });
  });
});

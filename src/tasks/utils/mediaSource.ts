import { createHash } from 'crypto';
import { STATUS_CODES } from 'http';
import path from 'path';
import { ChildProcessError } from '../../lib/childProcess.js';
import { proxySettings } from './mediaFetch.js';
import type { MediaSourceInfo, MediaUnsupportedReason, MediaFailure } from '../../types.js';

/**
 * `yt-dlp -O` template: a JSON object of just these fields. A full --dump-single-json
 * runs to tens of MB for a multi-hour VOD (every format, heatmaps), which overflows the
 * exec output buffer.
 */
export const MEDIA_INFO_TEMPLATE = '%(.{extractor_key,id,title,duration,live_status,release_timestamp,timestamp,' +
    'uploader,channel,webpage_url,thumbnail,chapters,direct,playlist_id})j';

// The two failures a lookup reports itself, worded like yt-dlp's own so one classifier reads both
const NO_VIDEO = 'ERROR: No video found at this URL';
const SEVERAL_VIDEOS = 'ERROR: Several videos at this URL (a playlist, a channel, or a page embedding more than one)';

/** What a yt-dlp lookup reports about a URL that it can download. */
export interface MediaInfo {
    extractor: string;
    id: string;
    /** A plain media file, not a page: Generic extractor, served by a direct fetch. */
    direct: boolean;
    title?: string;
    durationSec?: number;
    liveStatus?: string;
    startedAt?: string;
    uploader?: string;
    webpageUrl?: string;
    thumbnailUrl?: string;
    chapters?: { title: string; startSeconds: number; endSeconds: number }[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** A line of the output as a message may quote it. The id can be made from a link (see LINK_READERS). */
const quoted = (line: string) => printable(line.replace(/("id":\s*"| video #)(?:[^"\\]|\\.)*/g, '$1…')).slice(0, 200);

/**
 * Parses the `-O MEDIA_INFO_TEMPLATE` output: one JSON line per video found (yt-dlp may print
 * warnings before them). A page where yt-dlp finds nothing exits 0 with no output; a
 * playlist or channel prints a line per entry, each carrying the playlist's id.
 */
export function parseMediaInfo(stdout: string): MediaInfo {
    const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
    if (lines.length === 0) throw new Error(NO_VIDEO);
    let raw: Record<string, unknown>;
    try {
        raw = JSON.parse(lines[lines.length - 1]);
    } catch {
        throw new Error(`yt-dlp printed unreadable media info: ${quoted(lines[lines.length - 1])}`);
    }
    if (lines.length > 1 || str(raw.playlist_id)) throw new Error(SEVERAL_VIDEOS);
    const line = lines[0];
    const extractor = str(raw.extractor_key);
    const id = raw.id === undefined || raw.id === null ? undefined : String(raw.id);
    if (!extractor || !id) {
        throw new Error(`yt-dlp media info lacks an extractor or id: ${quoted(line)}`);
    }
    const started = positive(raw.release_timestamp) ?? positive(raw.timestamp);
    const chapters = Array.isArray(raw.chapters)
        ? raw.chapters.flatMap((c: any) => typeof c?.start_time === 'number' && typeof c?.end_time === 'number'
            ? [{ title: String(c.title ?? ''), startSeconds: c.start_time, endSeconds: c.end_time }]
            : [])
        : [];
    return {
        extractor,
        id,
        direct: raw.direct === true,
        title: str(raw.title),
        durationSec: positive(raw.duration),
        liveStatus: str(raw.live_status),
        startedAt: started === undefined ? undefined : new Date(started * 1000).toISOString(),
        uploader: str(raw.uploader) ?? str(raw.channel),
        // yt-dlp appends a #__youtubedl_smuggle fragment (the embedding page as referer)
        webpageUrl: str(raw.webpage_url)?.split('#__youtubedl_smuggle')[0],
        thumbnailUrl: str(raw.thumbnail),
        chapters: chapters.length ? chapters : undefined,
    };
}

/** Whether a lookup result is a plain media file rather than a page yt-dlp extracts from. */
export const isDirectFile = (info: MediaInfo): boolean => info.extractor === 'Generic' && info.direct;

const sensitiveMediaQueryKeys = new Set([
    'keypairid', 'token', 'accesstoken', 'authtoken', 'auth', 'authorization', 'signature', 'sig', 'key', 'apikey',
    'password', 'passwd', 'credential', 'credentials', 'h', 'hash', 'jwt', 'bearer', 'policy',
    'expires', 'expiry', 'session', 'sessionid', 'secret', 'clientsecret', 'oauthtoken',
    'awsaccesskeyid', 'googleaccessid', 'hdnts', 'hdnea', 'authkey', 'securitytoken', 'cookie',
]);

/** Informational URLs must not expose access credentials. The input URL is kept for transfer. */
export function sanitizeMediaUrl(value: string | undefined): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
        url.username = '';
        url.password = '';
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) {
            const normalized = key.toLowerCase().replace(/[-_]/g, '');
            if (sensitiveMediaQueryKeys.has(normalized) || /token|password|passwd|secret|credential|signature|(^|[-_])sig($|[-_])/i.test(key)
                || normalized.startsWith('xamz') || normalized.startsWith('xgoog')) {
                url.searchParams.delete(key);
            }
        }
        return url.toString();
    } catch {
        return undefined;
    }
}

/**
 * A URL as a log line may show it: only the origin when it is http(s), a
 * placeholder for any other URL, and unchanged when it is not a URL (a path).
 * Paths and arbitrary query keys can grant access too, e.g. the hash in
 * vimeo.com/<id>/<hash>, so no denylist of query keys is enough.
 */
export function loggableUrl(value: string): string {
    if (!URL.canParse(value)) return value;
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : '<url>';
}

/** The id at the source. For the readers of LINK_READERS, the name of the page or the file. */
function shownId(info: MediaInfo): string | undefined {
    if (!LINK_READERS.includes(info.extractor)) return info.id.split('?')[0];
    // A file that the server found itself has its name as the id, and no page
    if (!info.webpageUrl) return info.direct ? info.id : undefined;
    if (!URL.canParse(info.webpageUrl)) return undefined;
    const { name } = path.posix.parse(new URL(info.webpageUrl).pathname);
    try { return decodeURIComponent(name) || undefined; }
    catch { return name; }
}

/** For a video with no title, yt-dlp makes one from the id: `generic video #<id>`. */
function shownTitle({ extractor, id, title }: MediaInfo): string | undefined {
    if (!title?.endsWith(` video #${id}`)) return title;
    return LINK_READERS.includes(extractor) ? undefined : title.split('?')[0];
}

/** The API view of a looked-up source. */
export function toSourceInfo(info: MediaInfo): MediaSourceInfo {
    return {
        kind: isDirectFile(info) ? 'file' : 'yt-dlp',
        extractor: info.extractor,
        id: shownId(info),
        title: shownTitle(info),
        durationSeconds: info.durationSec,
        liveStatus: info.liveStatus,
        startedAt: info.startedAt,
        uploader: info.uploader,
        webpageUrl: sanitizeMediaUrl(info.webpageUrl),
        thumbnailUrl: sanitizeMediaUrl(info.thumbnailUrl),
        chapters: info.chapters,
    };
}

const urlHash = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 16);

/**
 * The data-dir file name and Spaces object name for a looked-up video: stable per video,
 * `[A-Za-z0-9_-]` only. YouTube keeps its bare id and Facebook its `fb-` prefix, the keys
 * existing media already carries. Generic and HTML5 ids are page or file names that repeat
 * across sites. Other providers can have per-tenant ids, so new keys include the source
 * origin and original id in a digest; sanitizing an id must not make distinct ids collide.
 */
export function cacheKeyFor(info: MediaInfo, url: string): string {
    if (LINK_READERS.includes(info.extractor)) return `url-${urlHash(url)}`;
    const id = info.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    if (info.extractor === 'Youtube') return id;
    if (info.extractor === 'Facebook') return `fb-${id}`;
    const extractor = info.extractor.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 40);
    const origin = new URL(info.webpageUrl ?? url).origin;
    return `${extractor}-${id}-${urlHash(JSON.stringify([info.extractor, origin, info.id]))}`;
}

interface ErrorClass {
    reason: Exclude<MediaUnsupportedReason, 'error'>;
    pattern: RegExp;
    hint?: string;
}

// Only failures that no amount of waiting fixes; anything unmatched stays retryable
// (bot-check walls, network blips, 403s while a post-live VOD is processing). Facebook's
// "The video is not available, Facebook said: ..." is deliberately absent: yt-dlp emits it
// for any interstitial, including the transient one served while a post-live VOD
// processes. Its login wall (raise_login_required's default message) only fires on a real
// login form, never on bot-checks. A 404 counts only for the page itself ("Unable to
// download webpage"), not for a media fragment of a VOD that is still processing.
const PERMANENT_ERRORS: ErrorClass[] = [
    { reason: 'unsupported', pattern: /Unsupported URL|No video found at this URL|Invalid YouTube video ID/i,
      hint: 'Send the URL of a video page, a page that embeds a video player, or a media file.' },
    { reason: 'playlist', pattern: /Several videos at this URL/i,
      hint: "Send the URL of the meeting's own video." },
    { reason: 'embed_only', pattern: /embed-only video/i,
      hint: 'The video plays only where it is embedded: send the URL of the page that embeds it.' },
    { reason: 'login_required', pattern: /only available for registered users|only works when logged-in/i,
      hint: 'The source requires an account. For Vimeo, a player.vimeo.com/video/<id> URL or the page that embeds the video may work.' },
    { reason: 'drm', pattern: /DRM protected/i },
    { reason: 'unavailable', pattern: /video unavailable|private video|has been removed/i },
    { reason: 'not_found', pattern: /Unable to download webpage: HTTP Error (?:404|410)/i },
];

/** A status returned by the plain HTTP transfer, not by a fragment downloader. */
export class MediaHttpError extends Error {
    constructor(readonly status: number, url: string, statusText: string) {
        super(`HTTP error getting ${loggableUrl(url)}: status: ${status} ${statusText}`);
        this.name = 'MediaHttpError';
    }
}

/** Classifies a yt-dlp failure. `reason: 'error'` is the retryable remainder. */
export function classifyMediaError(err: unknown): { reason: MediaUnsupportedReason; permanent: boolean; hint?: string } {
    if (err instanceof MediaHttpError && (err.status === 404 || err.status === 410)) {
        return { reason: 'not_found', permanent: true };
    }
    const message = (err as Error)?.message ?? '';
    const match = PERMANENT_ERRORS.find((c) => c.pattern.test(message));
    return match
        ? { reason: match.reason, permanent: true, hint: match.hint }
        : { reason: 'error', permanent: false };
}

/**
 * YouTube's bot check. It judges the address the request came from, not the video, so every
 * further request from that address (the media proxy, shared by all tasks) can prolong it.
 */
export const isBotCheckError = (err: unknown): boolean =>
    /sign in to confirm you['\u2019]?(?:re| are) not a bot/i.test((err as Error)?.message ?? '');

export const isPermanentMediaError = (err: unknown): boolean => classifyMediaError(err).permanent;

const errorLines = (text: string): string[] =>
    [...new Set(text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('ERROR:')))];

/**
 * Text of yt-dlp as a message may hold it. Clean the text before any cut: a cut inside the
 * proxy address leaves a part that no longer matches.
 *
 * Failure prose does not need the object path or query. Preserve the provider origin
 * so callbacks, MCP histories and seed exports cannot become usable signed links.
 */
export function printable(text: string): string {
    return withoutQueries(withoutAddresses(text)
        .replace(LINK_READER_TEXT, (_, tag: string, rest: string) => `${tag} ${knownReason(rest)}`));
}

/** Without the proxy, and with only the origin of each link. */
function withoutAddresses(text: string): string {
    const settings = proxySettings();
    const cut = settings.reduce((rest, setting) => rest.split(setting).join('<proxy>'), text)
        .replace(/https?:\/\/[^\s"<>]+/gi, value => {
            try { return new URL(value).origin; }
            catch { return '[redacted media URL]'; }
        });
    // After the links are cut: a link to the host of the proxy must not keep its path
    return settings.reduce(withoutProxyParts, cut);
}

// The readers that make the id of a video from its link: the text after the last slash, decoded,
// with the query and the fragment. With a slash in the query, the id is the end of a secret, and
// nothing in it shows that. It stands before the reason, and it can hold a colon or a line break.
// So nothing of their text is shown but the words that we know: a form that we missed then hides
// a detail, and shows no secret. `[info]` prints the same id.
const LINK_READERS = ['Generic', 'HTML5MediaEmbed'];
const LINK_READER_TEXT = /(\[(?:generic|html5|info)\]) ((?:(?!\n(?:ERROR|WARNING|\[))[\s\S])*)/gi;

const REASON_NOT_SHOWN = 'reason not shown';
const KNOWN_WORDS = [
    REASON_NOT_SHOWN,
    // What yt-dlp could not do
    'Unable to download webpage', 'Unable to download JSON metadata', 'Unable to download', 'Unable to extract', 'Unable to connect to proxy',
    'Tunnel connection failed: 407', 'CONNECT tunnel failed, response 407',
    'Failed to download m3u8 information', 'Failed to download MPD manifest', 'Failed to parse JSON', 'No video formats found',
    'Requested format is not available', 'is not a valid URL', 'Response data has no m3u header',
    'Falling back on generic information extractor', 'Downloading webpage', 'Extracting URL', 'Following redirect',
    // What the site answered
    'This video is DRM protected', 'This video is not available from your location due to geo restriction',
    'caused by Cloudflare anti-bot challenge', 'Access to this webpage has been blocked',
    // What the network answered
    'Failed to resolve', 'Could not resolve proxy', 'Could not resolve host', 'Name or service not known', 'Temporary failure in name resolution',
    'Failed to connect', 'Failed to establish a new connection', 'Connection refused', 'Connection reset by peer', 'Connection aborted',
    'Remote end closed connection without response', 'Network is unreachable', 'No route to host', 'timed out', 'IncompleteRead',
    'certificate verify failed', 'Too many redirects',
];
const HTTP_ERROR = /^HTTP Error (\d{3})/i;

/** The words of the text that we know, in their order. */
function knownReason(text: string): string {
    // The words of the permanent classes are known too, so a cleaned message keeps its class
    const words = new RegExp([...PERMANENT_ERRORS.map(({ pattern }) => pattern.source), ...KNOWN_WORDS.map(literal), 'HTTP Error \\d{3}'].join('|'), 'gi');
    const found = new Set<string>();
    for (const [match] of text.matchAll(words)) {
        // A class can hold two of the parts, as in `Unable to download webpage: HTTP Error 404`
        for (const part of match.split(': ')) {
            const status = HTTP_ERROR.exec(part)?.[1];
            const name = status && STATUS_CODES[status];
            found.add(name ? `${part}: ${name}` : part);
        }
    }
    return [...found].slice(0, 8).join(': ') || REASON_NOT_SHOWN;
}

// The id of another reader is a real one, but it can still hold the query of the link
const QUERY_IN_ID = /(\[[\w:.+-]+\] (?:(?!: |\[[\w:.+-]+\] )[^?\n])*)\?(?:(?!: )[^\n])*/g;
const QUERY = /\?[\w.~%-]+=[^\s"'<>]*/g;
const withoutQueries = (text: string) => text.replace(QUERY_IN_ID, '$1').replace(QUERY, '');

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** yt-dlp prints the address of a proxy that it cannot reach in parts: `host='H', port=P`, `Failed to connect to H port P`. */
function withoutProxyParts(text: string, setting: string): string {
    const address = setting.includes('://') ? setting : `http://${setting}`;
    if (!URL.canParse(address)) return text;
    const { hostname, port } = new URL(address);
    if (!hostname) return text;
    const host = literal(hostname.replace(/^\[|\]$/g, ''));
    const user = `(?:(?<![^\\s/@'"])[^\\s/@'"]{1,200}@)?`;
    const rest = `(?:\\]?:\\d+| port \\d+|(\\\\?['"]), port=\\d+)?`;
    // A name with a dot or a colon is an address wherever it stands. A host can also be called
    // `proxy`, so a bare word is one only where an address can stand.
    const before = /[.:]/.test(hostname) ? `(?<![\\w.:-])`
        : `(?:(?<=host=\\\\?['"])|(?<=[/@[])|(?<=resolve (?:proxy: |host: |hostname |\\\\?['"]))|(?<=connect to )(?=\\S+ port \\d)|(?<![\\w.:-])(?=\\w+:${port || '\\d+'}\\b))`;
    return text.replace(new RegExp(`${user}\\[?${before}${host}(?![\\w-]|\\.\\w)${rest}`, 'gi'), '<proxy>$1');
}

const reasonOf = (text: string): MediaUnsupportedReason => classifyMediaError(new Error(text)).reason;

/** The line of the text where the permanent class of the text matches, and where in the line. */
function permanentLine(text: string): { line: string; at: number } | undefined {
    for (const { pattern } of PERMANENT_ERRORS) {
        const match = pattern.exec(text);
        if (!match) continue;
        const start = text.lastIndexOf('\n', match.index) + 1;
        const end = text.indexOf('\n', match.index);
        return { line: text.slice(start, end < 0 ? undefined : end), at: match.index - start };
    }
    return undefined;
}

/**
 * The yt-dlp `ERROR:` line(s) of a failure, without the wrapper and warning noise. When the
 * words of the permanent class are on another line, as in an excerpt of ytDlpFailure, that
 * line stays too: the message classifies as the failure does.
 */
export function mediaErrorMessage(err: unknown, clean = printable): string {
    const message = (err as Error)?.message ?? String(err);
    const errors = errorLines(message);
    if (!errors.length) return clean(message);
    const kept = errors.join('\n');
    const classLine = reasonOf(kept) === reasonOf(message) ? undefined : permanentLine(message)?.line.trim();
    return clean(classLine ? `${kept}\n${classLine}` : kept);
}

const MAX_FAILURE_LENGTH = 600;
const FAILURE_TAIL_LENGTH = 300;
const EXCERPT_LENGTH = 200;

const tail = (text: string, length: number): string =>
    text.length > length ? `…${text.slice(-length)}` : text;

/** The part of the line where a permanent class matches, at most EXCERPT_LENGTH chars. */
function permanentExcerpt(text: string): string | undefined {
    const found = permanentLine(text);
    if (!found) return undefined;
    const { line, at } = found;
    if (line.length <= EXCERPT_LENGTH) return line;
    const from = Math.max(0, Math.min(at - 50, line.length - EXCERPT_LENGTH));
    return line.slice(from, from + EXCERPT_LENGTH);
}

/**
 * A failed yt-dlp run as a new error that is safe to print. The raw error holds the whole
 * stderr or, when the process cannot start, the argv (the media URL and the proxy with its
 * password); none of it travels further. The message holds yt-dlp's `ERROR:` lines, which
 * the classifiers read. Without one, it names the kind of failure.
 */
export function ytDlpFailure(err: unknown, options: { timeoutMs?: number } = {}): Error {
    const exited = err instanceof ChildProcessError ? err : undefined;
    const startCode = exited ? undefined : (err as NodeJS.ErrnoException | undefined)?.code;
    if (startCode && /^E[A-Z]+$/.test(startCode)) return new Error(`yt-dlp could not start (${startCode})`);

    const text = printable(exited ? exited.stderr : (err as Error | undefined)?.message ?? String(err));

    // A cut must not change how the failure is classified: when it drops the words that
    // a permanent class reads, those words come back as an excerpt.
    const keepingClass = (build: (room: number) => string): Error => {
        const plain = build(0);
        const excerpt = reasonOf(plain) === reasonOf(text) ? undefined : permanentExcerpt(text);
        return new Error(excerpt ? `${build(excerpt.length + 1)}\n${excerpt}` : plain);
    };

    const errors = errorLines(text);
    if (errors.length) {
        const all = errors.join('\n');
        return keepingClass((room) => {
            const limit = MAX_FAILURE_LENGTH - room;
            return all.length > limit ? `${all.slice(0, Math.max(limit - 1, errors[0].length))}…` : all;
        });
    }

    if (!exited) return keepingClass((room) => tail(text, MAX_FAILURE_LENGTH - room));

    let kind: string;
    if (exited.killed && options.timeoutMs !== undefined) kind = `yt-dlp did not finish within its time limit of ${options.timeoutMs / 1000}s`;
    else if (exited.signal) kind = `yt-dlp stopped by ${exited.signal}`;
    else kind = `yt-dlp exited with code ${exited.code}`;

    const output = text.trim();
    if (!output) return new Error(kind);
    return keepingClass((room) => `${kind}: ${tail(output, FAILURE_TAIL_LENGTH - room)}`);
}

/** A failure of source resolution or raw transfer, distinguished from later processing. */
export class MediaDownloadError extends Error {
    readonly mediaFailure: MediaFailure;

    constructor(cause: unknown, retryable?: boolean) {
        // The text of yt-dlp is clean here (see ytDlpFailure), and the server added its own words to
        // it, as the hint. A second pass of `printable` would take them for words of a link reader.
        super(mediaErrorMessage(cause, (text) => withoutQueries(withoutAddresses(text))), { cause });
        this.name = 'MediaDownloadError';
        const classified = classifyMediaError(cause);
        this.mediaFailure = {
            reason: classified.reason,
            retryable: !classified.permanent && retryable !== false,
            ...(classified.hint && { hint: classified.hint }),
        };
    }
}

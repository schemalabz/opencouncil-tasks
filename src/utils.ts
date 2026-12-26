import fs from 'fs';
import express, { Router } from 'express';
import { CallbackServer } from './lib/CallbackServer.js';
import { assertFetchableUrl } from './lib/fetchableUrl.js';
import { createHash } from 'crypto';

export const tryGetFromEnvOrFile = (key: string, path: string) => {
    if (process.env[key]) {
        console.log(`Using ${key} from environment`);
        return JSON.parse(process.env[key] as string);
    }
    if (fs.existsSync(path)) {
        console.log(`Using ${key} from file`);
        return JSON.parse(fs.readFileSync(path, 'utf8'));
    }

    return null;
}

export const getFromEnvOrFile = (key: string, path: string) => {
    const value = tryGetFromEnvOrFile(key, path);
    if (!value) {
        throw new Error(`Missing ${key} in environment or file ${path}`);
    }
    return value;
}

// Parse rather than pattern-match: the previous regex had no provision for
// query strings, so it rejected every callback URL carrying one.
export const validateUrl = (url: string) => {
    try {
        assertFetchableUrl(url);
        return true;
    } catch {
        return false;
    }
};

// The hosts a task may report to, comma-separated: the app's deployment
// hosts. An entry `*.example.org` matches every subdomain, which is how the
// PR previews (pr-N.opencouncil.dev) fit in one entry. Unset means any host,
// which keeps a local setup working. Production sets it, so a request cannot
// point the callback (and its payload) elsewhere.
const callbackHostsAllowed = (): string[] | null => {
    const raw = process.env.CALLBACK_HOSTS_ALLOWED?.trim();
    if (!raw) {
        return null;
    }
    return raw.split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
};

const hostMatches = (hostname: string, entry: string): boolean =>
    entry.startsWith('*.') ? hostname.endsWith(entry.slice(1)) : hostname === entry;

export const validateCallbackUrl = (url: unknown): boolean => {
    let parsed: URL;
    try {
        parsed = assertFetchableUrl(url);
    } catch {
        return false;
    }
    const allowed = callbackHostsAllowed();
    if (allowed === null) {
        return true;
    }
    const hostname = parsed.hostname.toLowerCase();
    return allowed.some(entry => hostMatches(hostname, entry));
};

export const validateYoutubeUrl = (url: string) => /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.?be)\/.+$/.test(url);

/**
 * Extract a meeting identifier from a callback URL.
 * e.g. "https://opencouncil.gr/api/cities/athens/meetings/may18_3_2026/taskStatuses/..." → "athens/may18_3_2026"
 */
export function extractMeetingId(callbackUrl: string): string {
    const match = callbackUrl.match(/cities\/([^/]+)\/meetings\/([^/]+)/);
    return match ? `${match[1]}/${match[2]}` : 'unknown';
}

/**
 * Extract the caller's task status id from a callback URL.
 * The same id addresses the task on this server, so the caller and the server
 * never hold two identities for one task.
 * e.g. ".../meetings/may18_3_2026/taskStatuses/clx123?token=..." → "clx123"
 * Returns null when the URL carries no such id — the CLI and the observability
 * check have no opencouncil task status behind them. The id also becomes a path
 * parameter of /tasks/{taskId}/cancel, so only a URL-safe one is accepted;
 * cuids and uuids both qualify.
 */
export function taskStatusIdFromUrl(callbackUrl: string): string | null {
    const match = callbackUrl.match(/\/taskStatuses\/([A-Za-z0-9_-]+)(?:[?#]|$)/);
    return match ? match[1] : null;
}

export const getExpressAppWithCallbacks = (): express.Express => {
    const app = express();
    const port = process.env.PORT || 3000;

    // The callback route is public (the diarization service posts to it), so
    // it parses bounded bodies only. An identify result carries three segment
    // arrays for the whole meeting, a few MB for the longest councils, so the
    // bound leaves room. The task routes parse their 100 MB bodies after
    // authentication, in server.ts.
    const callbackRouter = Router();
    callbackRouter.use(express.json({ limit: '25mb' }));
    const callbackServer = CallbackServer.getInstance(callbackRouter, '/callback');
    app.use('/callback', callbackRouter);
    return app;
}

export const formatTime = (time: number): string => {
    const hours = Math.floor(time / 3600);
    const minutes = Math.floor((time % 3600) / 60);
    const seconds = Math.floor(time % 60);
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
};

/**
 * Whether the storage is a server of local development. Only such a server has a
 * plain http address, and no service outside this computer can read from it.
 */
export const isLocalStorage = (): boolean =>
    process.env.DO_SPACES_ENDPOINT?.startsWith('http://') ?? false;

/**
 * Whether a file address has the bucket in the path and not in the host: a local
 * storage, and the shared storage of the PR previews (DO_SPACES_PATH_STYLE).
 */
export const isPathStyleStorage = (): boolean =>
    isLocalStorage() || process.env.DO_SPACES_PATH_STYLE === 'true';

/**
 * Utility class for compressing long IDs into shorter ones and vice versa.
 * Maintains a bidirectional mapping between long and short IDs.
 */
export class IdCompressor {
    private shortIdToLong = new Map<string, string>();
    private longIdToShort = new Map<string, string>();

    /**
     * Adds a long ID to the maps, deriving its short ID from a hash of it.
     * Short IDs end up in prompts, so they must not change between runs: random ones
     * made every prompt unique and no run could be replayed or served from cache.
     * @param longId The long ID to compress
     * @returns The corresponding short ID
     */
    public addLongId(longId: string): string {
        if (this.longIdToShort.has(longId)) {
            return this.longIdToShort.get(longId)!;
        }

        let shortId = IdCompressor.hashShortId(longId, 0);
        for (let attempt = 1; this.shortIdToLong.has(shortId); attempt++) {
            shortId = IdCompressor.hashShortId(longId, attempt);
        }

        this.shortIdToLong.set(shortId, longId);
        this.longIdToShort.set(longId, shortId);
        return shortId;
    }

    // 8 characters of a-z, 0-9
    private static hashShortId(longId: string, attempt: number): string {
        const digest = createHash('sha256').update(attempt ? `${longId}:${attempt}` : longId).digest();
        const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
        return Array.from(digest.subarray(0, 8), byte => alphabet[byte % alphabet.length]).join('');
    }

    /**
     * Checks if a short ID exists in the compressor.
     * @param shortId The short ID to check
     * @returns True if the short ID exists, false otherwise
     */
    public hasShortId(shortId: string): boolean {
        return this.shortIdToLong.has(shortId);
    }

    /**
     * Gets the long ID corresponding to a short ID.
     * @param shortId The short ID
     * @returns The corresponding long ID
     */
    public getLongId(shortId: string): string {
        if (!this.shortIdToLong.has(shortId)) {
            console.error(`Short ID ${shortId} not found`);
        }

        return this.shortIdToLong.get(shortId)!;
    }

    /**
     * Gets the long ID corresponding to a short ID, throwing an error if not found.
     * Use this for critical decompression where silent failures would cause data corruption.
     * @param shortId The short ID
     * @returns The corresponding long ID
     * @throws Error if the short ID is not found
     */
    public getLongIdOrThrow(shortId: string): string {
        if (!this.shortIdToLong.has(shortId)) {
            const available = Array.from(this.shortIdToLong.keys()).slice(0, 10).join(', ');
            throw new Error(
                `Short ID ${shortId} not found in IdCompressor.\n` +
                `Available IDs (showing first 10): ${available}...`
            );
        }
        return this.shortIdToLong.get(shortId)!;
    }

    /**
     * Gets the short ID corresponding to a long ID.
     * @param longId The long ID
     * @returns The corresponding short ID
     */
    public getShortId(longId: string): string {
        if (!this.longIdToShort.has(longId)) {
            console.error(`Long ID ${longId} not found`);
        }

        return this.longIdToShort.get(longId)!;
    }

    /**
     * Returns the number of compressed IDs in the compressor.
     * @returns The number of ID mappings
     */
    public size(): number {
        return this.longIdToShort.size;
    }
}

/**
 * Generates a stable UUID for a subject based on its properties using SHA-256.
 * The same subject content will always generate the same UUID.
 *
 * @param subject Object containing subject properties
 * @param subject.name The subject name
 * @param subject.description The subject description
 * @param subject.agendaItemIndex Optional agenda item index (number, string, or special values)
 * @param truncate Optional: truncate hash to specified length (default: full 64 chars)
 * @returns A stable hash-based UUID
 */
export function generateSubjectUUID(
    subject: {
        name: string;
        description: string;
        agendaItemIndex?: number | string | "BEFORE_AGENDA" | "OUT_OF_AGENDA" | null;
    },
    truncate?: number
): string {
    const hash = createHash('sha256');
    const agendaStr = subject.agendaItemIndex?.toString() || 'NO_AGENDA';
    hash.update(subject.name + subject.description + agendaStr);
    const fullHash = hash.digest('hex');

    return truncate ? fullHash.substring(0, truncate) : fullHash;
}

/**
 * Format token count with appropriate unit (tokens, k tokens, M tokens).
 * Examples: "800 tokens", "83.2k tokens", "1.2M tokens"
 * @param tokens The number of tokens
 * @returns Formatted string
 */
export function formatTokenCount(tokens: number): string {
    if (tokens < 1000) {
        return `${tokens} tokens`;
    } else if (tokens < 1_000_000) {
        const k = tokens / 1000;
        return `${k.toFixed(1)}k tokens`;
    } else {
        const m = tokens / 1_000_000;
        return `${m.toFixed(1)}M tokens`;
    }
}
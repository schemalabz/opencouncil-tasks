import fs from 'fs';
import { fileURLToPath } from 'url';
import type { ArchiveStore } from '../lib/archive/store.js';

export type Check = { name: string; ok: boolean; detail?: string; fix?: string };

export type SelftestConfig = {
    /** Where this process writes (ARCHIVE_URL). */
    write: ArchiveStore;
    /** ARCHIVE_READ_URLS, in order. */
    reads: ArchiveStore[];
    /** ARCHIVE_PUBLISH_URL. */
    publish: ArchiveStore | null;
    /** Resolves when the model key answers; spends nothing. */
    model: () => Promise<void>;
    /** The process environment, to catch two .env lines run together. */
    env?: Record<string, string | undefined>;
};

/** The variables this project reads, as .env.example lists them, set or commented out; null when it can't be read. */
function projectVariables(): string[] | null {
    try {
        return [...fs.readFileSync(fileURLToPath(new URL('../../.env.example', import.meta.url)), 'utf8').matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]);
    } catch {
        return null;
    }
}

const SETUP = 'docs/evals.md#setting-up';
const ACCESS = 'docs/evals.md#getting-access';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function isRefusal(e: unknown): boolean {
    const { code, statusCode } = (e ?? {}) as { code?: string; statusCode?: number };
    return statusCode === 403 || code === 'AccessDenied' || code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch';
}

async function probe(store: ArchiveStore): Promise<void> {
    const key = `selftest/${process.pid}-${Date.now()}`;
    await store.put(key, 'probe', 'text/plain');
    const back = (await store.get(key))?.toString();
    let listed = false;
    for await (const k of store.list('selftest/')) if (k === key) listed = true;
    if (back !== 'probe' || !listed) throw new Error(`wrote a probe but read back ${JSON.stringify(back)}, listed ${listed}`);
}

async function check(name: string, fix: string | ((e: unknown) => string), fn: () => Promise<string | void>): Promise<Check> {
    try {
        const detail = await fn();
        return { name, ok: true, ...(detail && { detail }) };
    } catch (e) {
        return { name, ok: false, detail: message(e), fix: typeof fix === 'string' ? fix : fix(e) };
    }
}

/** Everything an engineer's machine needs to replay production's runs and share evidence, one check each. */
export async function runSelftest(cfg: SelftestConfig): Promise<Check[]> {
    const checks: Check[] = [];

    // A .env line that lost its newline puts the next variable's assignment inside this value, so that variable is never set.
    // Only names the project reads count: a base64 secret's padding looks like an assignment too.
    const names = cfg.env ? projectVariables() : null;
    const glued = names ? Object.entries(cfg.env ?? {}).filter(([, v]) => v !== undefined && names.some(n => v.includes(`${n}=`))).map(([k]) => k) : [];
    if (glued.length) {
        checks.push({ name: '.env lines', ok: false, detail: `${glued.join(', ')} hold${glued.length === 1 ? 's' : ''} another assignment`, fix: 'two lines in .env are run together: put the second on its own line' });
    }

    checks.push(await check(`write ${cfg.write.url}`, `ARCHIVE_URL must be a writable file:// directory or bucket (${SETUP})`, () => probe(cfg.write)));

    if (cfg.reads.length === 0) {
        checks.push({ name: 'shared archives', ok: false, detail: "none configured: production's runs can't be read from here", fix: `set ARCHIVE_READ_URLS (${SETUP})` });
    }
    for (const read of cfg.reads) {
        checks.push(await check(`read ${read.url}`, e => isRefusal(e) ? `this key has no read grant on ${read.url}: ask for one (${ACCESS})` : `check ARCHIVE_S3_ENDPOINT and the network (${SETUP})`, async () => {
            let first: string | undefined;
            for await (const k of read.list('')) { first = k; break; }
            if (!first) return 'empty';
            if (!(await read.get(first))) throw new Error(`listed ${first} but could not read it`);
            return `read ${first}`;
        }));
    }

    if (!cfg.publish) {
        checks.push({ name: 'publish', ok: false, detail: 'no publish target configured', fix: `set ARCHIVE_PUBLISH_URL to the team bucket (${SETUP})` });
    } else {
        const target = cfg.publish;
        checks.push(await check(`publish to ${target.url}`, e => isRefusal(e) ? `this key has no read/write grant on ${target.url}: ask for one (${ACCESS})` : `check ARCHIVE_PUBLISH_URL (${SETUP})`, () => probe(target)));
    }

    for (const read of cfg.reads.filter(r => r.url !== cfg.publish?.url)) {
        checks.push(await check(`${read.url} refuses writes`, e => `expected a refusal, got: ${message(e)}`, async () => {
            try {
                await read.put(`selftest/refusal-${process.pid}-${Date.now()}`, 'probe', 'text/plain');
            } catch (e) {
                if (isRefusal(e)) return 'refused';
                throw e;
            }
            throw Object.assign(new Error(`this key can write ${read.url}`), { wrote: true });
        }));
        const last = checks[checks.length - 1];
        if (!last.ok && last.detail?.startsWith('this key can write')) {
            last.fix = `use a key with a read-only grant on ${read.url}; the probe it wrote is under selftest/ (${ACCESS})`;
        }
    }

    checks.push(await check('model key answers', `set ANTHROPIC_API_KEY (${SETUP})`, async () => { await cfg.model(); }));
    return checks;
}

export function formatChecks(checks: Check[], url: string): string {
    const lines = checks.map(c => `${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `: ${c.detail}` : ''}${c.fix ? `\n    → ${c.fix}` : ''}`);
    return [...lines, `archive: ${url}`].join('\n');
}

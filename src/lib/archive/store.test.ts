import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { archiveBanner, archiveKeys, configuredArchive, fsStore, layeredStore, openArchive, s3Store, type ArchiveStore, type S3Like } from './store.js';

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
    const out: string[] = [];
    for await (const key of iter) out.push(key);
    return out;
}

/** In-memory S3 that pages listings two keys at a time. */
function fakeS3(): S3Like & { objects: Map<string, { body: Buffer; contentType?: string; acl?: string }> } {
    const objects = new Map<string, { body: Buffer; contentType?: string; acl?: string }>();
    const missing = () => Object.assign(new Error('missing'), { code: 'NoSuchKey', statusCode: 404 });
    const reply = <T>(fn: () => T) => ({ promise: async () => fn() });
    return {
        objects,
        putObject: (p) => reply(() => {
            objects.set(p.Key, { body: Buffer.from(p.Body as Buffer | string), contentType: p.ContentType, acl: p.ACL });
            return {};
        }),
        getObject: (p) => reply(() => {
            const o = objects.get(p.Key);
            if (!o) throw missing();
            return { Body: o.body };
        }),
        headObject: (p) => reply(() => {
            const o = objects.get(p.Key);
            if (!o) throw Object.assign(new Error('missing'), { code: 'NotFound', statusCode: 404 });
            return { ContentLength: o.body.length };
        }),
        listObjectsV2: (p) => reply(() => {
            const keys = [...objects.keys()].filter(k => k.startsWith(p.Prefix ?? '')).sort();
            const start = p.ContinuationToken ? Number(p.ContinuationToken) : 0;
            const page = keys.slice(start, start + 2);
            const next = start + 2 < keys.length ? String(start + 2) : undefined;
            return { Contents: page.map(Key => ({ Key })), IsTruncated: next !== undefined, NextContinuationToken: next };
        }),
    };
}

function contract(name: string, make: () => ArchiveStore) {
    describe(name, () => {
        let store: ArchiveStore;
        beforeEach(() => { store = make(); });

        it('round-trips strings and buffers', async () => {
            await store.put('a/b/one.txt', 'hello', 'text/plain');
            await store.put('a/two.bin', Buffer.from([0, 1, 2, 255]));

            expect((await store.get('a/b/one.txt'))?.toString()).toBe('hello');
            expect(await store.get('a/two.bin')).toEqual(Buffer.from([0, 1, 2, 255]));
            expect(await store.exists('a/b/one.txt')).toBe(true);
        });

        it('reports an absent key as null / false', async () => {
            expect(await store.get('nope/missing.json')).toBeNull();
            expect(await store.exists('nope/missing.json')).toBe(false);
        });

        it('lists keys under a prefix, sorted, excluding others', async () => {
            for (const key of ['runs/s/2/x', 'runs/s/1/b', 'runs/s/1/a', 'runs/t/1/a', 'other/z', 'runs/sx/1']) {
                await store.put(key, key);
            }
            expect(await collect(store.list('runs/s/'))).toEqual(['runs/s/1/a', 'runs/s/1/b', 'runs/s/2/x']);
            expect(await collect(store.list('runs/s'))).toEqual(['runs/s/1/a', 'runs/s/1/b', 'runs/s/2/x', 'runs/sx/1']);
            expect(await collect(store.list('absent/'))).toEqual([]);
        });
    });
}

describe('fsStore', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    contract('contract', () => fsStore(dir));

    it('leaves no temp files behind', async () => {
        const store = fsStore(dir);
        await store.put('x/y/z.json', '{}');
        await store.put('x/y/z.json', '{"again":true}');
        const all = fs.readdirSync(dir, { recursive: true }).map(String);
        expect(all.filter(f => f.includes('.tmp-'))).toEqual([]);
        expect(fs.readFileSync(path.join(dir, 'x/y/z.json'), 'utf8')).toBe('{"again":true}');
    });
});

describe('s3Store', () => {
    contract('contract', () => s3Store('bucket', fakeS3()));

    it('names the bucket, the variables and the fix when the key is refused, keeping the code', async () => {
        const s3 = fakeS3();
        const denied = () => ({ promise: async () => { throw Object.assign(new Error('Access Denied'), { code: 'AccessDenied', statusCode: 403 }); } });
        const store = s3Store('prod', { ...s3, getObject: denied, listObjectsV2: denied });
        await expect(store.get('k')).rejects.toMatchObject({ code: 'AccessDenied', message: expect.stringMatching(/s3:\/\/prod refused this key.*ARCHIVE_S3_KEY.*getting-access/) });
        await expect(collect(store.list('p/'))).rejects.toThrow(/s3:\/\/prod refused this key/);
    });

    it('writes private objects with the given content type', async () => {
        const s3 = fakeS3();
        await s3Store('bucket', s3).put('k', 'v', 'application/json');
        expect(s3.objects.get('k')).toMatchObject({ contentType: 'application/json', acl: undefined });
    });
});

describe('openArchive', () => {
    it('opens file:// and s3:// urls, caching per url', () => {
        const a = openArchive('file:///tmp/archive-test');
        expect(a.url).toBe('file:///tmp/archive-test');
        expect(openArchive('file:///tmp/archive-test')).toBe(a);
        expect(openArchive('s3://some-bucket').url).toBe('s3://some-bucket');
    });

    it('rejects other schemes, and a key prefix after the bucket', () => {
        expect(() => openArchive('http://example.com')).toThrow();
        expect(() => openArchive('s3://media-bucket/archive')).toThrow(/no key prefix/);
    });
});

describe('layeredStore', () => {
    let dirs: string[];
    const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'layer-')); dirs.push(d); return d; };
    beforeEach(() => { dirs = []; });
    afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

    contract('contract (write layer only)', () => layeredStore(fsStore(fs.mkdtempSync(path.join(os.tmpdir(), 'layer-'))), []));

    it('writes only to the write store', async () => {
        const write = fsStore(tmp()), read = fsStore(tmp());
        await layeredStore(write, [read]).put('k', 'v');
        expect(await write.exists('k')).toBe(true);
        expect(await read.exists('k')).toBe(false);
    });

    it('reads the first layer that has a key, write layer first', async () => {
        const write = fsStore(tmp()), a = fsStore(tmp()), b = fsStore(tmp());
        await b.put('only-b', 'b');
        await a.put('both', 'a');
        await b.put('both', 'b');
        await write.put('mine', 'w');
        await a.put('mine', 'a');
        const store = layeredStore(write, [a, b]);
        expect((await store.get('only-b'))?.toString()).toBe('b');
        expect((await store.get('both'))?.toString()).toBe('a');
        expect((await store.get('mine'))?.toString()).toBe('w');
        expect(await store.get('absent')).toBeNull();
        expect(await store.exists('only-b')).toBe(true);
        expect(await store.exists('absent')).toBe(false);
    });

    it('lists every layer merged, sorted and without duplicates', async () => {
        const write = fsStore(tmp()), a = fsStore(tmp()), b = fsStore(tmp());
        for (const k of ['p/3', 'p/1']) await write.put(k, k);
        for (const k of ['p/2', 'p/1', 'q/1']) await a.put(k, k);
        for (const k of ['p/4', 'p/2']) await b.put(k, k);
        expect(await collect(layeredStore(write, [a, b]).list('p/'))).toEqual(['p/1', 'p/2', 'p/3', 'p/4']);
    });

    it('says which layer holds a key', async () => {
        const write = fsStore(tmp()), read = fsStore(tmp());
        await read.put('r', 'r');
        await write.put('w', 'w');
        const store = layeredStore(write, [read]);
        expect(await store.whereIs('r')).toBe(read);
        expect(await store.whereIs('w')).toBe(write);
        expect(await store.whereIs('absent')).toBeNull();
    });

    it('names every layer in its url', () => {
        const write = fsStore('/tmp/w');
        expect(layeredStore(write, [s3Store('a', fakeS3()), s3Store('b', fakeS3())]).url).toBe('file:///tmp/w (+ read: s3://a, s3://b)');
    });

    it('fails, naming the layer, when a layer cannot be read', async () => {
        const broken: ArchiveStore = {
            url: 's3://broken',
            put: async () => {},
            get: async () => { throw new Error('connect ECONNREFUSED'); },
            exists: async () => { throw new Error('connect ECONNREFUSED'); },
            async *list() { throw new Error('connect ECONNREFUSED'); },
        };
        const store = layeredStore(fsStore(tmp()), [broken]);
        await expect(store.get('k')).rejects.toThrow(/s3:\/\/broken.*ECONNREFUSED/);
        await expect(store.exists('k')).rejects.toThrow(/s3:\/\/broken/);
        await expect(collect(store.list('p/'))).rejects.toThrow(/s3:\/\/broken/);
    });
});

// An opened archive is kept for the process under its URL, so each test here opens URLs no other test uses.
describe('archive configuration', () => {
    const saved = { ...process.env };
    const vars = ['ARCHIVE_URL', 'ARCHIVE_READ_URLS', 'ARCHIVE_S3_KEY', 'ARCHIVE_S3_SECRET', 'DO_SPACES_KEY', 'DO_SPACES_SECRET'];
    beforeEach(() => { for (const v of vars) delete process.env[v]; });
    afterEach(() => { for (const v of vars) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; } });

    it('layers the read archives under the write archive', () => {
        process.env.ARCHIVE_URL = 'file:///tmp/eng-archive-cfg';
        process.env.ARCHIVE_READ_URLS = 's3://team-cfg, s3://prod-cfg';
        process.env.ARCHIVE_S3_KEY = 'k';
        process.env.ARCHIVE_S3_SECRET = 's';
        expect(openArchive().url).toBe('file:///tmp/eng-archive-cfg (+ read: s3://team-cfg, s3://prod-cfg)');
        expect(configuredArchive()?.url).toBe(openArchive().url);
    });

    it('an explicit url opens that archive alone', () => {
        process.env.ARCHIVE_READ_URLS = 's3://team-cfg';
        process.env.ARCHIVE_S3_KEY = 'k';
        expect(openArchive('file:///tmp/alone').url).toBe('file:///tmp/alone');
    });

    it('read archives alone make the archive configured, writing to the local default', () => {
        process.env.ARCHIVE_READ_URLS = 's3://prod-cfg2';
        process.env.ARCHIVE_S3_KEY = 'k';
        expect(configuredArchive()?.url).toMatch(/^file:\/\/.*archive \(\+ read: s3:\/\/prod-cfg2\)$/);
    });

    it('an empty read list means no read archives', () => {
        process.env.ARCHIVE_URL = 'file:///tmp/offline-cfg';
        process.env.ARCHIVE_READ_URLS = '';
        expect(openArchive().url).toBe('file:///tmp/offline-cfg');
        expect(configuredArchive()?.url).toBe('file:///tmp/offline-cfg');
    });

    it('says in its banner which archives answer, and when none is shared', () => {
        process.env.ARCHIVE_URL = 'file:///tmp/banner-cfg';
        expect(archiveBanner()).toBe("archive: file:///tmp/banner-cfg (no shared archives configured, so production's runs can't be read from here: see docs/evals.md#setting-up)");
        process.env.ARCHIVE_READ_URLS = 's3://prod-banner';
        process.env.ARCHIVE_S3_KEY = 'k';
        expect(archiveBanner()).toBe('archive: file:///tmp/banner-cfg (+ read: s3://prod-banner)');
    });

    // A banner line in its place lets the command go on with sinks that record nothing.
    it('throws instead of printing a banner when the archive cannot be opened', () => {
        process.env.ARCHIVE_URL = 'file:///tmp/banner-half';
        process.env.ARCHIVE_READ_URLS = 's3://prod-banner-half';
        expect(() => archiveBanner()).toThrow(/ARCHIVE_S3_KEY/);
    });

    it('refuses the DO_SPACES fallback for shared archives', () => {
        process.env.ARCHIVE_READ_URLS = 's3://prod-cfg3';
        process.env.DO_SPACES_KEY = 'media-key';
        process.env.DO_SPACES_SECRET = 'media-secret';
        expect(() => openArchive()).toThrow(/ARCHIVE_S3_KEY/);
    });
});

describe('archiveKeys', () => {
    const date = new Date('2026-03-04T23:30:00Z');
    const trace = 'ab'.repeat(16);

    it('builds date-partitioned keys from UTC date parts', () => {
        expect(archiveKeys.calls('eval', date, 'summarize', trace)).toBe(`eval/calls/2026/03/04/summarize/${trace}.jsonl.gz`);
        expect(archiveKeys.checks('production', date, trace)).toBe(`production/checks/2026/03/04/${trace}.jsonl`);
    });

    it('shards content-addressed keys by their first two chars', () => {
        expect(archiveKeys.response('f00dcafe', '2026-10-11T01:02:03.456Z', 'c1')).toBe('responses/f0/f00dcafe/2026-10-11T01-02-03-456Z_c1.json');
        expect(archiveKeys.blob('deadbeef')).toBe('blobs/sha256/de/deadbeef');
        expect(archiveKeys.blobByUrl('c0ffee')).toBe('blobs/by-url/c0/c0ffee');
    });
});

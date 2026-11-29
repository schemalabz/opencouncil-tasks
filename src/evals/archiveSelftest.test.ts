import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fsStore, type ArchiveStore } from '../lib/archive/store.js';
import { runSelftest, type Check } from './archiveSelftest.js';

const tmpStore = () => fsStore(fs.mkdtempSync(path.join(os.tmpdir(), 'selftest-')));
const denied = () => Object.assign(new Error('Access Denied.'), { code: 'AccessDenied', statusCode: 403 });

/** A store whose writes are refused, as a read-only key sees a bucket. */
function readOnly(store: ArchiveStore, url: string): ArchiveStore {
    return { ...store, url, put: async () => { throw denied(); } };
}

const byName = (checks: Check[], pattern: RegExp) => checks.filter(c => pattern.test(c.name));
const model = async () => {};

describe('runSelftest', () => {
    it('passes a complete engineer setup, with production refusing writes', async () => {
        const productionDir = tmpStore();
        await productionDir.put('production/calls/x', 'run');
        const production = readOnly(productionDir, 's3://prod');
        const team = tmpStore();
        const checks = await runSelftest({ write: tmpStore(), reads: [team, production], publish: team, model });
        expect(checks.filter(c => !c.ok)).toEqual([]);
        expect(byName(checks, /refuses writes/).map(c => c.name)).toEqual(['s3://prod refuses writes']);
        expect(byName(checks, /^read s3:\/\/prod/)[0].detail).toBe('read production/calls/x');
    });

    it('fails when a read-only archive accepts a write, saying which', async () => {
        const production = tmpStore();
        const checks = await runSelftest({ write: tmpStore(), reads: [production], publish: null, model });
        const refusal = byName(checks, /refuses writes/)[0];
        expect(refusal.ok).toBe(false);
        expect(refusal.fix).toMatch(/read-only grant/);
    });

    it('fails, with the fix, when nothing shared is configured', async () => {
        const checks = await runSelftest({ write: tmpStore(), reads: [], publish: null, model });
        const failed = checks.filter(c => !c.ok);
        expect(failed.map(c => c.fix)).toEqual([
            expect.stringMatching(/ARCHIVE_READ_URLS/),
            expect.stringMatching(/ARCHIVE_PUBLISH_URL/),
        ]);
    });

    it('reports a read archive the key cannot read', async () => {
        const blocked: ArchiveStore = { ...tmpStore(), url: 's3://blocked', async *list() { throw denied(); } };
        const checks = await runSelftest({ write: tmpStore(), reads: [blocked], publish: null, model });
        const read = byName(checks, /^read s3:\/\/blocked/)[0];
        expect(read.ok).toBe(false);
        expect(read.fix).toMatch(/read grant/);
    });

    it('catches two .env lines run together, naming only the variable', async () => {
        const env = { BATCH_FIRST_PHASE1: 'trueARCHIVE_URL=s3://bucket', ARCHIVE_URL: 'file:///x', CALLBACK: 'https://x/y?token=abc' };
        const checks = await runSelftest({ write: tmpStore(), reads: [], publish: null, model, env });
        expect(byName(checks, /\.env/)).toEqual([expect.objectContaining({ ok: false, detail: 'BATCH_FIRST_PHASE1 holds another assignment' })]);
    });

    it('does not mistake a padded base64 secret for a second assignment', async () => {
        const env = { MUX_TOKEN_SECRET: 'dGhpc2lzYVNFQ1JFVA==' };
        const checks = await runSelftest({ write: tmpStore(), reads: [], publish: null, model, env });
        expect(byName(checks, /\.env/)).toEqual([]);
    });

    it('catches a project variable glued onto a URL, naming only the holder', async () => {
        const env = { ARCHIVE_S3_ENDPOINT: 'https://fra1.digitaloceanspaces.comARCHIVE_S3_KEY=abc' };
        const checks = await runSelftest({ write: tmpStore(), reads: [], publish: null, model, env });
        expect(byName(checks, /\.env/)).toEqual([expect.objectContaining({ ok: false, detail: 'ARCHIVE_S3_ENDPOINT holds another assignment' })]);
    });

    it('reports a model key that does not answer', async () => {
        const checks = await runSelftest({ write: tmpStore(), reads: [], publish: null, model: async () => { throw new Error('401 invalid x-api-key'); } });
        const m = byName(checks, /model/)[0];
        expect(m).toMatchObject({ ok: false, detail: expect.stringContaining('401') });
        expect(m.fix).toMatch(/ANTHROPIC_API_KEY/);
    });
});

describe('runSelftest, unreachable read archive', () => {
    it('does not report an archive it cannot reach as refusing writes, and points the read failure at the network', async () => {
        const down = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' });
        const unreachable: ArchiveStore = { ...tmpStore(), url: 's3://unreachable', put: async () => { throw down(); }, async *list() { throw down(); } };
        const checks = await runSelftest({ write: tmpStore(), reads: [unreachable], publish: null, model });
        expect(byName(checks, /^read s3:\/\/unreachable/)[0]).toMatchObject({ ok: false, fix: expect.stringMatching(/ARCHIVE_S3_ENDPOINT/) });
        expect(byName(checks, /unreachable refuses writes/)[0]).toMatchObject({ ok: false, detail: expect.stringContaining('ECONNREFUSED') });
    });
});

describe('runSelftest, list-only grant', () => {
    it('fails a read archive whose key can list but not read objects', async () => {
        const dir = tmpStore();
        await dir.put('production/calls/x', 'run');
        const listOnly: ArchiveStore = { ...dir, url: 's3://list-only', get: async () => { throw denied(); } };
        const checks = await runSelftest({ write: tmpStore(), reads: [listOnly], publish: null, model });
        expect(byName(checks, /^read s3:\/\/list-only/)[0]).toMatchObject({ ok: false, fix: expect.stringMatching(/read grant/) });
    });
});

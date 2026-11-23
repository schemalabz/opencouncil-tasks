import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CONSOLE_METHODS = ['debug', 'log', 'info', 'warn', 'error'] as const;

let restore: (() => void) | undefined;

afterEach(() => {
    restore?.();
    restore = undefined;
    vi.unstubAllEnvs();
    vi.resetModules();
});

describe('logSetup with LOG_FORMAT=json', () => {
    // Each module has its own tests; this one runs them together, as the server does.
    it('puts one JSON line on stdout and its text copy in app.log', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-setup-'));
        const savedConsole = CONSOLE_METHODS.map(method => console[method]);
        const out = process.stdout.write, err = process.stderr.write;
        restore = () => {
            process.stdout.write = out;
            process.stderr.write = err;
            CONSOLE_METHODS.forEach((method, i) => { console[method] = savedConsole[i]; });
        };
        const stdout: string[] = [];
        process.stdout.write = ((chunk: unknown) => { stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
        vi.stubEnv('LOG_FORMAT', 'json');
        vi.stubEnv('LOG_DIR', dir);
        vi.resetModules();
        await import('./logSetup.js');
        const { writeToHostLog } = await import('./logPersistence.js');

        console.error('\x1b[31mcombo\x1b[39m failed');
        await writeToHostLog('barrier'); // writes on one stream complete in order

        expect(stdout).toHaveLength(1);
        expect(JSON.parse(stdout[0])).toMatchObject({ level: 'error', msg: 'combo failed' });
        const file = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
        expect(file).toMatch(/ ERROR combo failed\n/);
        expect(file).not.toContain('{"level"');
    });

    // In a vitest worker, console is not the object that Node's own warning printer
    // writes to, so the server's start is run in a process of its own.
    it('logs a process warning as one warn record, not as an error', () => {
        const child = startWithWarning({ LOG_FORMAT: 'json' });

        expect(child.status).toBe(0);
        expect(child.stderr).toBe('');
        const records = child.stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
        expect(records.filter(record => record.level === 'error')).toEqual([]);
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
            level: 'warn',
            msg: 'NOTE: The AWS SDK for JavaScript (v2) will enter maintenance mode',
        });
    });
});

describe('logSetup without LOG_FORMAT', () => {
    it('leaves a process warning to Node, which prints it on stderr', () => {
        const child = startWithWarning({ LOG_FORMAT: '' });

        expect(child.status).toBe(0);
        expect(child.stdout).toBe('');
        expect(child.stderr).toMatch(/^\(node:\d+\) NOTE: The AWS SDK for JavaScript \(v2\) will enter maintenance mode\n/);
    });
});

/** Runs logSetup in a new process, as the server does, and emits a warning as the AWS SDK v2 does at start. */
function startWithWarning(env: Record<string, string>) {
    const script = [
        "await import('./src/lib/logSetup.js');",
        "process.emitWarning('The AWS SDK for JavaScript (v2) will enter maintenance mode', { type: 'NOTE' });",
    ].join('\n');
    return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
        cwd: path.resolve(__dirname, '../..'),
        env: { ...process.env, LOG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'log-setup-')), ...env },
        encoding: 'utf8',
    });
}

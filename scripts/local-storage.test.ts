import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const OFFSETS = [0, 1, 2, 3, 10, 11, 12, 13];

vi.setConfig({ testTimeout: 30_000 });

// Stands in for SeaweedFS, which CI does not have. As the real one, `server` opens its
// eight ports some time after its start and exits when one is taken, and `shell` needs
// the master port only. WEED_S3_DELAY_MS opens the S3 port later than the others.
const WEED = `#!${process.execPath}
const fs = require('fs'), net = require('net');
const args = process.argv.slice(2);
if (args[0] === 'shell') {
    const master = args.find(a => a.startsWith('-master=')).match(/:(\\d+)\\./)[1];
    net.connect(+master, '127.0.0.1')
        .on('connect', () => { console.log('  bucket\\tsize:0'); process.exit(0); })
        .on('error', () => process.exit(1));
} else {
    fs.appendFileSync(process.env.WEED_STARTS, process.pid + '\\n');
    process.on('SIGTERM', () => process.exit(0));
    const s3 = args.find(a => a.startsWith('-s3.port='));
    const ports = args.filter(a => /port(\\.grpc)?=[1-9]/.test(a));
    const open = a => net.createServer(socket => {
        socket.on('error', () => {});
        socket.on('data', () => socket.end('HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\n\\r\\n'));
    }).on('error', () => process.exit(1)).listen(+a.split('=')[1], '127.0.0.1', () => {
        if (a === s3) fs.writeFileSync('s3-opened', String(Date.now()));
    });
    setTimeout(() => ports.filter(a => a !== s3).forEach(open), 300);
    setTimeout(() => open(s3), 300 + Number(process.env.WEED_S3_DELAY_MS || 0));
}
`;

// Stands in for `npx nodemon` of dev.sh and for `npm run smoke` of smoke.sh. As with the
// real ones, a shell that does not pass a signal on is between the first process and the
// one that works. The worker records whether the storage server outlives it, and a first
// line `exit <code>` on its input ends the program.
const PROGRAM = `#!${process.execPath}
const fs = require('fs'), { spawn } = require('child_process');
const record = pid => fs.appendFileSync(process.env.PROGRAM_STARTS, pid + '\\n');
if (process.argv[2] === 'worker') {
    const storage = () => fs.readFileSync(process.env.WEED_STARTS, 'utf8').trim().split('\\n').map(Number)
        .every(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    process.on('SIGTERM', () => setTimeout(() => {
        if (fs.existsSync(process.env.WEED_STARTS)) fs.writeFileSync(process.env.PROGRAM_STARTS + '-storage', String(storage()));
        process.exit(0);
    }, 500));
    setInterval(() => {}, 1000);
    record(process.pid);
} else {
    record(process.pid);
    const shell = spawn('sh', ['-c', '"$0" worker & wait', __filename], { stdio: 'inherit' });
    record(shell.pid);
    process.on('SIGTERM', () => shell.kill('SIGTERM'));
    shell.on('exit', code => process.exit(code ?? 143));
    process.stdin.on('data', data => process.exit(Number(/^exit (\\d+)/.exec(data)[1])));
}
`;

const NGROK = `#!${process.execPath}
const log = process.argv.find(a => a.startsWith('--log=')).slice(6);
require('fs').writeFileSync(process.env.NGROK_STARTS, process.pid + '\\n');
require('fs').writeFileSync(log, 'url=https://stub.invalid\\n');
setInterval(() => {}, 1000);
`;

let dir: string;
let port: number;
let children: ChildProcess[];
let servers: net.Server[];

function listen(onPort: number, host = '127.0.0.1'): Promise<net.Server> {
    return new Promise((resolve, reject) => {
        const server = net.createServer(socket => socket.on('error', () => {}));
        server.on('error', reject);
        server.listen(onPort, host, () => { servers.push(server); resolve(server); });
    });
}

const close = (server: net.Server) => new Promise(resolve => server.close(resolve));

async function freePort(): Promise<number> {
    for (let base = 22000 + Math.floor(Math.random() * 900); ; base = 22000 + ((base + 20) % 900)) {
        const held = await Promise.allSettled(OFFSETS.map(offset => listen(base + offset)));
        await Promise.all(servers.splice(0).map(close));
        if (held.every(h => h.status === 'fulfilled')) return base;
    }
}

function run(command: string[], env: Record<string, string> = {}) {
    const child = spawn(command[0], command.slice(1), {
        env: {
            ...process.env,
            PATH: `${dir}/bin:${process.env.PATH}`,
            WEED_STARTS: `${dir}/starts`,
            PROGRAM_STARTS: `${dir}/program`,
            NGROK_STARTS: `${dir}/ngrok`,
            ...env,
        },
        stdio: 'pipe',
    });
    children.push(child);
    let output = '';
    child.stdin.on('error', () => {});
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    const started = Date.now();
    // `exit`, not `close`: the output of a server that outlives the script stays open.
    const ended = new Promise<{ code: number | null; output: string; ms: number }>(resolve =>
        child.on('exit', code => setTimeout(() => resolve({ code, output, ms: Date.now() - started }), 50)));
    return { child, ended };
}

// As dev.sh and smoke.sh use it.
const start = (folder: string, env?: Record<string, string>) => run(['bash', '-c', `
    set -euo pipefail
    source "${SCRIPTS}/local-storage.sh"
    storage_start "${dir}/${folder}" ${port} key secret STORAGE_PORT
`], env);

const pids = (file: string) => fs.existsSync(`${dir}/${file}`)
    ? fs.readFileSync(`${dir}/${file}`, 'utf8').trim().split('\n').map(Number)
    : [];
const weedStarts = () => pids('starts');

function isAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(condition: () => boolean) {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    expect(condition()).toBe(true);
}

beforeEach(async () => {
    children = [];
    servers = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-storage-'));
    fs.mkdirSync(`${dir}/bin`);
    fs.writeFileSync(`${dir}/bin/weed`, WEED, { mode: 0o755 });
    port = await freePort();
});

afterEach(async () => {
    children.forEach(child => child.kill('SIGKILL'));
    [...weedStarts(), ...pids('program'), ...pids('ngrok')].filter(isAlive).forEach(pid => process.kill(pid, 'SIGKILL'));
    await Promise.all(servers.map(close));
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('storage_start', () => {
    it('is ready when the S3 port of its own server answers', async () => {
        const result = await start('a', { WEED_S3_DELAY_MS: '1500' }).ended;
        const readyAt = Date.now();

        expect(result.output).toContain(`Storage is ready on http://localhost:${port} (pid ${weedStarts()[0]})`);
        expect(result.code).toBe(0);
        expect(readyAt).toBeGreaterThan(Number(fs.readFileSync(`${dir}/a/s3-opened`, 'utf8')));
    });

    it.each(OFFSETS)('refuses a port in use before it starts a server (port + %i)', async offset => {
        await listen(port + offset);
        const result = await start('a').ended;

        expect(result.output).toContain(`port ${port + offset} is in use`);
        expect(result.output).toContain('STORAGE_PORT');
        expect(result.code).toBe(1);
        expect(result.ms).toBeLessThan(5000);
        expect(weedStarts()).toEqual([]);
    });

    it('refuses a port in use on the other address of localhost', async context => {
        await listen(port, '::1').catch(() => context.skip());
        const result = await start('a').ended;

        expect(result.output).toContain(`port ${port} is in use`);
        expect(weedStarts()).toEqual([]);
    });

    it('does not take the server of another folder for its own', async () => {
        await start('a').ended;
        const second = await start('b').ended;

        expect(second.output).not.toContain('Storage is ready');
        expect(second.code).toBe(1);
        expect(weedStarts()).toHaveLength(1);
    });

    it('is ready for one of two starts at the same time', async () => {
        const results = await Promise.all([start('a').ended, start('b').ended]);

        expect(results.map(r => r.code).sort()).toEqual([0, 1]);
        expect(results.filter(r => r.output.includes('Storage is ready'))).toHaveLength(1);
    });

    it('refuses the files of a server that runs on other ports', async () => {
        await start('a').ended;
        const [first] = weedStarts();
        port = await freePort();
        const second = await start('a').ended;

        expect(second.output).toContain(`pid ${first}`);
        expect(second.code).toBe(1);
        expect(weedStarts()).toEqual([first]);
    });
});

describe('archive-storage.sh', () => {
    // A copy, for its own files and ports: the original always uses port 9250.
    const archive = (command: string, env?: Record<string, string>) => {
        fs.mkdirSync(`${dir}/scripts`, { recursive: true });
        fs.copyFileSync(`${SCRIPTS}/local-storage.sh`, `${dir}/scripts/local-storage.sh`);
        const script = fs.readFileSync(`${SCRIPTS}/archive-storage.sh`, 'utf8');
        expect(script).toContain('storage_use_port 9250');
        fs.writeFileSync(`${dir}/scripts/archive-storage.sh`, script.replace('storage_use_port 9250', `storage_use_port ${port}`));
        return run(['bash', `${dir}/scripts/archive-storage.sh`, command], env);
    };

    it.each(['SIGTERM', 'SIGKILL'] as const)('stops the server of a start that %s ended', async signal => {
        const interrupted = archive('start', { WEED_S3_DELAY_MS: '3000' });
        await until(() => weedStarts().length === 1);
        interrupted.child.kill(signal);
        await interrupted.ended;
        const [pid] = weedStarts();
        expect(isAlive(pid)).toBe(true);

        const stopped = await archive('stop').ended;

        expect(stopped.output).toContain(`pid ${pid}`);
        expect(isAlive(pid)).toBe(false);
    });

    it('starts nothing while its server runs, and starts again after a stop', async () => {
        await archive('start').ended;
        const [first] = weedStarts();
        const second = await archive('start').ended;
        expect(second.output).toContain(`already running (pid ${first})`);
        expect(second.code).toBe(0);
        expect(weedStarts()).toEqual([first]);

        await archive('stop').ended;
        const again = await archive('start').ended;
        expect(again.output).toContain('Storage is ready');
        expect(weedStarts()).toHaveLength(2);
    });

    it('waits for the server of an interrupted start', async () => {
        const interrupted = archive('start', { WEED_S3_DELAY_MS: '2000' });
        await until(() => weedStarts().length === 1);
        interrupted.child.kill('SIGTERM');
        await interrupted.ended;
        const result = await archive('start').ended;

        expect(result.output).toContain('already running');
        expect(result.code).toBe(0);
        expect(fs.existsSync(`${dir}/.local-storage/archive/s3-opened`)).toBe(true);
        expect(weedStarts()).toHaveLength(1);
    });

    it('does not stop another program that has the recorded process id', async () => {
        const other = spawn('sleep', ['60']);
        children.push(other);
        fs.mkdirSync(`${dir}/.local-storage/archive`, { recursive: true });
        fs.writeFileSync(`${dir}/.local-storage/archive/storage.pid`, `${other.pid}\n`);

        const result = await archive('stop').ended;

        expect(result.output).toContain('Storage is not running');
        expect(isAlive(other.pid!)).toBe(true);
    });
});

describe.each([
    { script: 'dev.sh', program: 'npx' },
    { script: 'smoke.sh', program: 'npm' },
])('$script', ({ script, program }) => {
    // Copies, for their own files: the originals read .env and write to the checkout.
    const launch = (args: string[] = [], env: Record<string, string> = {}) => {
        fs.mkdirSync(`${dir}/scripts`);
        for (const file of fs.readdirSync(SCRIPTS).filter(name => name.endsWith('.sh'))) {
            fs.copyFileSync(`${SCRIPTS}/${file}`, `${dir}/scripts/${file}`);
        }
        fs.writeFileSync(`${dir}/bin/${program}`, PROGRAM, { mode: 0o755 });
        fs.writeFileSync(`${dir}/bin/ngrok`, NGROK, { mode: 0o755 });
        return run(['bash', `${dir}/scripts/${script}`, ...args], { STORAGE_PORT: String(port), DO_SPACES_ENDPOINT: '', ...env });
    };
    const programRuns = () => until(() => pids('program').length === 3);

    it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('stops the whole program, then the storage server, on %s', async signal => {
        const { child, ended } = launch();
        await programRuns();
        child.kill(signal);
        await ended;

        expect(pids('program').filter(isAlive)).toEqual([]);
        expect(fs.readFileSync(`${dir}/program-storage`, 'utf8')).toBe('true');
        expect(weedStarts().filter(isAlive)).toEqual([]);
    });

    // As when the terminal window closes, or an agent closes the pipe that it reads.
    it('stops everything when nobody reads its output', async () => {
        const { child, ended } = launch();
        await programRuns();
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill('SIGHUP');
        await ended;

        expect(pids('program').filter(isAlive)).toEqual([]);
        expect(pids('ngrok').filter(isAlive)).toEqual([]);
        expect(weedStarts().filter(isAlive)).toEqual([]);
    });

    // Ctrl+C reaches the script from the terminal, and again from npm.
    it.each(['SIGTERM', 'SIGINT'] as const)('completes the cleanup when a second %s arrives', async signal => {
        const { child, ended } = launch();
        await programRuns();
        child.kill(signal);
        await new Promise(resolve => setTimeout(resolve, 200));
        child.kill(signal);
        await ended;

        expect(pids('program').filter(isAlive)).toEqual([]);
        expect(weedStarts().filter(isAlive)).toEqual([]);
    });

    it('stops the program on SIGTERM when it runs with the real storage', async () => {
        const { child, ended } = script === 'dev.sh'
            ? launch(['--real-spaces'])
            : launch([], { DO_SPACES_ENDPOINT: 'https://stub.invalid' });
        await programRuns();
        child.kill('SIGTERM');
        await ended;

        expect(pids('program').filter(isAlive)).toEqual([]);
        expect(weedStarts()).toEqual([]);
    });

    it('gives its input to the program, and ends with the exit code of the program', async () => {
        const { child, ended } = launch();
        await programRuns();
        child.stdin.write('exit 7\n');
        const result = await ended;

        expect(result.code).toBe(7);
        expect(weedStarts().filter(isAlive)).toEqual([]);
    });
});

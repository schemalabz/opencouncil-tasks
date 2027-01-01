import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'cron-secret-value';

interface Alert { title: string; description: string; fields: { name: string; value: string }[]; footer: { text: string } }
interface Reply { status: number; body?: string; delayMs?: number }

let dir: string;
let server: http.Server;
let url: string;
let alerts: Alert[];
let webhookStatus: number;
let cronCalls: { url?: string; authorization?: string }[];
let cronReply: Reply;

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
    alerts = [];
    webhookStatus = 204;
    cronCalls = [];
    cronReply = { status: 200, body: '{"candidates":2}' };
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            if (req.url === '/webhook') {
                if (webhookStatus === 204) alerts.push(JSON.parse(body).embeds[0]);
                res.writeHead(webhookStatus).end();
                return;
            }
            cronCalls.push({ url: req.url, authorization: req.headers.authorization });
            setTimeout(() => res.writeHead(cronReply.status).end(cronReply.body), cronReply.delayMs ?? 0);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function start(command: string, args: string[], env: Record<string, string> = {}, cwd = REPO): Promise<{ code: number | null; output: string }> {
    return new Promise(resolve => {
        const child = spawn(command, args, {
            cwd,
            env: { ...process.env, ENV_FILE: '/dev/null', JOBS_DIR: dir, ALERT_WEBHOOK_URL: `${url}/webhook`, CRON_TARGET_URL: url, CRON_SECRET: SECRET, ...env },
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.on('close', code => resolve({ code, output }));
    });
}
const run = (script: string, args: string[], env?: Record<string, string>) => start(path.join(REPO, 'scripts', script), args, env);
const job = (args: string[], env?: Record<string, string>) => run('run-job.sh', args, env);
const lines = () => fs.readFileSync(path.join(dir, 'jobs.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

// A copy of the scripts with its own .env, in the place where they look for it on the host.
// The programs that reach other systems are stubs.
const app = () => path.join(dir, 'app');
function createApp(stubs: Record<string, string> = {}) {
    fs.mkdirSync(path.join(app(), 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(app(), 'bin'));
    for (const file of fs.readdirSync(path.join(REPO, 'scripts')).filter(name => name.endsWith('.sh'))) {
        fs.copyFileSync(path.join(REPO, 'scripts', file), path.join(app(), 'scripts', file));
    }
    fs.writeFileSync(path.join(app(), '.env'),
        `ALERT_WEBHOOK_URL=${url}/webhook\nCRON_TARGET_URL=${url}\nCRON_SECRET=from-the-file\nPG_URL=postgresql://user:pass@127.0.0.1:1/main\n`);
    for (const [name, body] of Object.entries(stubs)) {
        fs.writeFileSync(path.join(app(), 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
}
const runInApp = (command: string, args: string[], env: Record<string, string> = {}) => start(command, args, {
    ENV_FILE: '', ALERT_WEBHOOK_URL: '', CRON_TARGET_URL: '', CRON_SECRET: '', PG_URL: '', APP_DIR: app(),
    PATH: `${path.join(app(), 'bin')}:${process.env.PATH}`, ...env,
}, app());
// The command of a job as ops/crontab has it, so its options are the real ones.
const runCronLine = (name: string, env?: Record<string, string>) => {
    const command = fs.readFileSync(path.join(REPO, 'ops/crontab'), 'utf8').match(new RegExp(`cd \\$APP_DIR && \\./scripts/run-job\\.sh ${name} .*`))?.[0];
    if (!command) throw new Error(`ops/crontab has no job ${name}`);
    return runInApp('bash', ['-c', command], env);
};

describe('run-job.sh', () => {
    it('writes one line for a run, in the form that the log collector parses, and sends no alert', async () => {
        const { code } = await job(['demo', '--', 'echo', 'a "quoted"\nsecond line']);
        expect(code).toBe(0);
        expect(lines()).toEqual([{
            level: 'info', time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), msg: '[job] demo ok: a "quoted"\nsecond line',
            'job.name': 'demo', 'job.result': 'ok', 'job.exit_code': 0, 'job.duration_ms': expect.any(Number),
        }]);
        expect(alerts).toEqual([]);
    });

    it('puts what the command wrote to stderr into the log and the alert', async () => {
        await job(['demo', '--', 'sh', '-c', 'echo broken >&2; exit 1']);
        expect(lines()[0].msg).toBe('[job] demo failed: broken');
        expect(alerts.map(alert => alert.description)).toEqual(['broken']);
    });

    it('reads the webhook from the .env of the checkout', async () => {
        createApp();
        await runInApp('./scripts/run-job.sh', ['demo', '--', 'false']);
        expect(alerts).toHaveLength(1);
    });

    it('alerts one time while a job fails, and one time when it works again', async () => {
        const fail = ['demo', '--', 'sh', '-c', 'echo broken; exit 7'];
        expect((await job(fail)).code).toBe(7);
        await job(fail);
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 Scheduled job fails: demo']);
        expect(alerts[0].description).toBe('broken');
        expect(alerts[0].fields).toContainEqual({ name: 'Exit code', value: '`7`', inline: true });
        await job(['demo', '--', 'true']);
        await job(['demo', '--', 'true']);
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 Scheduled job fails: demo', '✅ Scheduled job works again: demo']);
        expect(alerts[1].description).toMatch(/^It failed 2 time\(s\) since /);
        expect(lines().map(line => line['job.result'])).toEqual(['failed', 'failed', 'ok', 'ok']);
    });

    it('sends the alert at the next run when the webhook refused it', async () => {
        webhookStatus = 404;
        await job(['demo', '--', 'false']);
        webhookStatus = 204;
        await job(['demo', '--', 'false']);
        expect(alerts).toHaveLength(1);
    });

    it('does not alert for an exit code that the command reported by itself', async () => {
        expect((await job(['demo', '--reported', '11 12', '--', 'sh', '-c', 'exit 12'])).code).toBe(12);
        expect(alerts).toEqual([]);
        expect(lines()[0]).toMatchObject({ level: 'warn', 'job.result': 'problem', 'job.exit_code': 12 });
        // 1 is a part of the text "11 12", and not one of its codes.
        await job(['demo', '--reported', '11 12', '--', 'sh', '-c', 'exit 1']);
        expect(alerts).toHaveLength(1);
    });

    it('stops a command at the time limit and alerts', async () => {
        const { code } = await job(['demo', '--limit', '1', '--', 'sleep', '30']);
        expect(code).toBe(124);
        expect(alerts[0].description).toContain('stopped after 1 seconds');
    });

    it('does not start a job whose previous run is not finished', async () => {
        const first = job(['demo', '--', 'sleep', '2']);
        await new Promise(resolve => setTimeout(resolve, 700));
        expect((await job(['demo', '--', 'echo', 'second'])).code).toBe(0);
        await first;
        expect(lines().map(line => line['job.result'])).toEqual(['skipped', 'ok']);
        expect(alerts).toEqual([]);
    });

    it('fails without a start of the command, and alerts at each run, when the folder of the state is read-only', async () => {
        const state = path.join(dir, 'state');
        const marker = path.join(dir, 'started');
        fs.mkdirSync(state, { mode: 0o555 });
        expect((await job(['demo', '--', 'touch', marker])).code).toBe(71);
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 Scheduled job fails: demo']);
        expect(alerts[0].description).toMatch(/^The command did not start: .*demo\.lock: Permission denied/);
        expect(alerts[0].footer.text).toBe('One alert for each run: the state of the job cannot be saved');
        expect(lines()).toMatchObject([{ level: 'error', 'job.result': 'failed', 'job.exit_code': 71 }]);
        await job(['demo', '--', 'touch', marker]);
        expect(alerts).toHaveLength(2);
        expect(fs.existsSync(marker)).toBe(false);
    });

    it('alerts when the folder of the jobs cannot be made, so that no log line and no state can be written', async () => {
        const file = path.join(dir, 'file');
        fs.writeFileSync(file, '');
        const { code } = await job(['demo', '--', 'true'], { JOBS_DIR: path.join(file, 'jobs') });
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 Scheduled job fails: demo']);
        expect(alerts[0].description).toMatch(/^The command did not start: mkdir: /);
        expect(code).toBe(71);
    });

    it('alerts for a read-only folder also when the job failed before and its alert went out', async () => {
        const state = path.join(dir, 'state');
        await job(['demo', '--', 'false']);
        fs.rmSync(path.join(state, 'demo.lock'));
        fs.chmodSync(state, 0o555);
        try {
            await job(['demo', '--', 'false']);
        } finally {
            fs.chmodSync(state, 0o755);
        }
        expect(alerts.map(alert => alert.fields.find(field => field.name === 'Exit code')?.value)).toEqual(['`1`', '`71`']);
    });

    it('takes a lock that breaks as a failure, and not as a run that is not finished', async () => {
        createApp({ flock: 'echo "flock: 9: No locks available" >&2; exit 71' });
        expect((await runInApp('./scripts/run-job.sh', ['demo', '--', 'true'])).code).toBe(71);
        await runInApp('./scripts/run-job.sh', ['demo', '--', 'true']);
        // The state can be written here, so it holds back the second alert.
        expect(alerts.map(alert => alert.description)).toEqual(['The command did not start: flock: 9: No locks available']);
        expect(lines().map(line => line['job.result'])).toEqual(['failed', 'failed']);
    });

    it('keeps the known secrets and the password of a URL out of the log and the alert', async () => {
        await job(['demo', '--', 'sh', '-c', 'echo "$CRON_SECRET $ALERT_WEBHOOK_URL postgresql://user:pa@ss@db.example/main"; exit 1']);
        const all = JSON.stringify([lines(), alerts]);
        expect(all).toContain('[secret] [secret] postgresql://user:[secret]@db.example/main');
        expect(all).not.toContain(SECRET);
        expect(all).not.toContain('/webhook');
        expect(all).not.toMatch(/pa@|ss@/);
    });

    it('alerts when the state file is empty, as a full disk leaves it', async () => {
        fs.mkdirSync(path.join(dir, 'state'));
        fs.writeFileSync(path.join(dir, 'state/demo.failing'), '');
        await job(['demo', '--', 'false']);
        expect(alerts).toHaveLength(1);
    });

    it('alerts when the webhook is set only after the job started to fail', async () => {
        await job(['demo', '--', 'false'], { ALERT_WEBHOOK_URL: '' });
        await job(['demo', '--', 'false']);
        expect(alerts).toHaveLength(1);
    });

    it('alerts again for a job that was off for more than 8 days while it failed', async () => {
        await job(['demo', '--', 'false']);
        const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
        fs.utimesSync(path.join(dir, 'state/demo.failing'), old, old);
        await job(['demo', '--', 'false']);
        expect(alerts).toHaveLength(2);
    });

    it('takes an output longer than one argument can be', async () => {
        expect((await job(['demo', '--', 'head', '-c', '300000', '/dev/zero'])).code).toBe(0);
        await job(['long', '--', 'sh', '-c', 'yes 0123456789 | head -c 300000; exit 1']);
        expect(lines()[1].msg.length).toBeGreaterThan(299_000);
        expect(alerts[0].description.length).toBeLessThanOrEqual(800);
    });
});

describe('call-cron.sh', () => {
    it('calls the route of the job with the secret and prints the answer', async () => {
        const { code, output } = await run('call-cron.sh', ['poll-livestreams?dryRun=true']);
        expect({ code, output }).toEqual({ code: 0, output: '{"candidates":2}\n' });
        expect(cronCalls).toEqual([{ url: '/api/cron/poll-livestreams?dryRun=true', authorization: `Bearer ${SECRET}` }]);
    });

    it('reads the target and the secret from the .env of the checkout', async () => {
        createApp();
        expect((await runInApp('./scripts/call-cron.sh', ['poll-decisions'])).code).toBe(0);
        expect(cronCalls).toEqual([{ url: '/api/cron/poll-decisions', authorization: 'Bearer from-the-file' }]);
    });

    it('fails with the status and the answer when the route fails', async () => {
        cronReply = { status: 500, body: '{"error":"database"}' };
        const { code, output } = await run('call-cron.sh', ['poll-decisions']);
        expect(code).toBe(1);
        expect(output).toContain('HTTP 500: {"error":"database"}');
    });

    it('fails when the app does not answer in time', async () => {
        cronReply = { status: 200, delayMs: 3000 };
        expect((await run('call-cron.sh', ['poll-decisions'], { CRON_TIMEOUT: '1' })).code).toBe(28);
    });

    it('refuses a job name that is not one path segment', async () => {
        expect((await run('call-cron.sh', ['../admin'])).code).toBe(64);
        expect(cronCalls).toEqual([]);
    });
});

describe('check-pgsync.sh', () => {
    const STARTED = '2026-01-01T00:00:00Z';
    const state = () => path.join(app(), 'pgsync.state');
    const env = (inspect: string, logs = '') => ({ PGSYNC_CHECK_STATE: state(), FAKE_INSPECT: inspect, FAKE_LOGS: logs });

    beforeEach(() => {
        createApp({ docker: 'case $1 in\n  inspect) [ -n "$FAKE_INSPECT" ] && echo "$FAKE_INSPECT" ;;\n  logs) echo "$FAKE_LOGS" ;;\n  *) exit 1 ;;\nesac' });
        fs.writeFileSync(state(), `0 ${STARTED} ${STARTED}\n`);
    });

    it.each([
        ['the container is missing', '', '', '🚨 PGSync daemon missing'],
        ['the daemon is down', `0 false ${STARTED}`, '', '🚨 PGSync daemon down'],
        ['the daemon restarted', `1 true ${STARTED}`, '', '🚨 PGSync daemon restarted'],
        ['the log has an error', `0 true ${STARTED}`, 'x:ERROR:pgsync: bad', '⚠️ PGSync errors'],
    ])('alerts by itself, with a code that ops/crontab names as reported: %s', async (_case, inspect, logs, title) => {
        await runCronLine('check-pgsync', env(inspect, logs));
        expect(alerts.map(alert => alert.title)).toEqual([title]);
        expect(lines()[0]).toMatchObject({ level: 'warn', 'job.result': 'problem' });
    });

    it('ends with 0 and no alert when all is well', async () => {
        await runCronLine('check-pgsync', env(`0 true ${STARTED}`));
        expect(alerts).toEqual([]);
        expect(lines()[0]).toMatchObject({ 'job.result': 'ok', 'job.exit_code': 0 });
    });

    it('fails when the webhook of the .env refuses the alert, and keeps the state for the next run', async () => {
        webhookStatus = 404;
        const before = fs.readFileSync(state(), 'utf8');
        expect((await runInApp('./scripts/check-pgsync.sh', [], env(`1 true ${STARTED}`))).code).toBe(3);
        expect(fs.readFileSync(state(), 'utf8')).toBe(before);
        await runCronLine('check-pgsync', env(`1 true ${STARTED}`));
        expect(lines()[0]).toMatchObject({ level: 'error', 'job.result': 'failed', 'job.exit_code': 3 });
    });
});

describe('check-wal.sh', () => {
    const lost = JSON.stringify({ meta: { collected_dbs: ['main'] }, replication_slots: [{ slot_name: 'demo_slot', slot_type: 'logical', active: false, wal_status: 'lost' }] });
    // Without this, a missing stub makes the script download pgmetrics.
    const env = { PGMETRICS_AUTO_INSTALL: '0', PGMETRICS_BIN: '', PGMETRICS_INSTALL_DIR: '' };

    it('alerts by itself and ends with 0 when a slot is lost', async () => {
        createApp({ bc: 'exit 1', pgmetrics: `echo '${lost}'` });
        await runCronLine('check-wal', env);
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 WAL Monitor Critical Alert']);
        expect(lines()[0]).toMatchObject({ 'job.result': 'ok', 'job.exit_code': 0 });
    });

    it('fails when it cannot read the database, and leaves the alert to run-job.sh', async () => {
        createApp({ bc: 'exit 1', pgmetrics: 'echo "no connection" >&2; exit 1' });
        await runCronLine('check-wal', env);
        expect(alerts.map(alert => alert.title)).toEqual(['🚨 Scheduled job fails: check-wal']);
        expect(alerts[0].description).toContain('no connection');
    });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crontab = fs.readFileSync(path.join(REPO, 'ops/crontab'), 'utf8');

let host: string;
const cronFile = () => path.join(host, 'etc/cron.d/opencouncil-tasks');
const rotateFile = () => path.join(host, 'etc/logrotate.d/opencouncil-tasks');
const savedDir = () => path.join(host, 'var/lib/opencouncil-tasks');
const run = (repo: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
    const { status, signal, stdout, stderr } = spawnSync(path.join(repo, 'scripts/install-jobs.sh'), args, { env: { ...process.env, HOST_ROOT: host, ...env }, encoding: 'utf8' });
    return { status, signal, output: stdout + stderr };
};
const install = (...args: string[]) => run(REPO, args);

beforeEach(() => { host = fs.mkdtempSync(path.join(os.tmpdir(), 'host-')); });
afterEach(() => { fs.rmSync(host, { recursive: true, force: true }); });

describe('install-jobs.sh', () => {
    it('shows the change with --check, and writes nothing', () => {
        const { status, output } = install('--check');
        expect(status).toBe(1);
        expect(output).toContain('+*/15 * * * *  root');
        expect(fs.readdirSync(host)).toEqual([]);
    });

    it('installs the files, and then finds nothing to do', () => {
        expect(install().status).toBe(0);
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(crontab);
        expect(fs.statSync(cronFile()).mode & 0o777).toBe(0o644);
        expect(fs.existsSync(path.join(host, 'etc/logrotate.d/opencouncil-tasks'))).toBe(true);
        expect(install('--check').status).toBe(0);
    });

    it('stops at an edit that a person made on the host, and drops it only with --replace', () => {
        install();
        const edited = crontab.replace('0 0,12 * * *', '# paused by hand 0 0,12 * * *');
        fs.writeFileSync(cronFile(), edited);
        const { status, output } = install();
        expect(status).toBe(2);
        expect(output).toContain('+# paused by hand');
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(edited);
        expect(install('--replace').status).toBe(0);
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(crontab);
    });

    it('stops when a person removed the schedule from the host', () => {
        install();
        fs.renameSync(cronFile(), `${cronFile()}.disabled`);
        expect(install().status).toBe(2);
        expect(fs.existsSync(cronFile())).toBe(false);
    });

    it('goes on when the repo holds the edit of the host, also with another change next to it', () => {
        install();
        // The last install wrote a different time for one job and had one job less.
        const saved = path.join(host, 'var/lib/opencouncil-tasks/crontab');
        const last = crontab.replace('0 0,12 * * *', '0 6,18 * * *').replace(/^.*prune-docker.*$/m, '# no cleanup yet');
        fs.writeFileSync(saved, last);
        fs.writeFileSync(cronFile(), last.replace('0 6,18 * * *', '0 0,12 * * *'));
        expect(install().status).toBe(0);
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(crontab);
    });

    it('stops at an edit when the host has no copy of the last install, and drops it only with --replace', () => {
        const edited = crontab.replace('0 0,12 * * *', '# paused by hand 0 0,12 * * *');
        fs.mkdirSync(path.dirname(cronFile()), { recursive: true });
        fs.writeFileSync(cronFile(), edited);
        const { status, output } = install();
        expect(status).toBe(2);
        expect(output).toContain('-# paused by hand');
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(edited);
        expect(install('--check').status).toBe(1);
        expect(install('--replace').status).toBe(0);
        expect(fs.readFileSync(cronFile(), 'utf8')).toBe(crontab);
    });

    describe('when a write fails', () => {
        const FAILED = 74;
        let work: string;
        beforeEach(() => { work = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-')); });
        afterEach(() => { fs.rmSync(work, { recursive: true, force: true }); });

        /** A checkout whose two files differ from the ones of each other version. */
        const checkout = (version: string) => {
            const repo = path.join(work, version);
            for (const file of ['scripts/install-jobs.sh', 'ops/crontab', 'ops/logrotate.conf']) {
                fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
                fs.copyFileSync(path.join(REPO, file), path.join(repo, file));
            }
            for (const file of ['ops/crontab', 'ops/logrotate.conf']) fs.appendFileSync(path.join(repo, file), `# ${version}\n`);
            return repo;
        };
        const content = (repo: string, file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
        const expectInstalled = (repo: string) => {
            expect(fs.readFileSync(cronFile(), 'utf8')).toBe(content(repo, 'ops/crontab'));
            expect(fs.readFileSync(rotateFile(), 'utf8')).toBe(content(repo, 'ops/logrotate.conf'));
            expect(run(repo, ['--check']).status).toBe(0);
        };
        const readOnly = <T>(dir: string, action: () => T): T => {
            fs.mkdirSync(dir, { recursive: true });
            fs.chmodSync(dir, 0o555);
            try { return action(); } finally { fs.chmodSync(dir, 0o755); }
        };

        it.each(['etc/cron.d', 'etc/logrotate.d', 'var/lib/opencouncil-tasks'])('ends with an error on a new host with %s read-only, and the next run installs', (dir) => {
            const { status, output } = readOnly(path.join(host, dir), () => install());
            expect(status).toBe(FAILED);
            expect(output).not.toContain('Installed.');
            expect(install().status).toBe(0);
            expectInstalled(REPO);
        });

        it.each(['etc/cron.d', 'etc/logrotate.d', 'var/lib/opencouncil-tasks'])('keeps the old file with %s read-only, and a later version installs', (dir) => {
            const [v1, v2, v3] = ['v1', 'v2', 'v3'].map(checkout);
            expect(run(v1).status).toBe(0);
            const { status, output } = readOnly(path.join(host, dir), () => run(v2));
            expect(status).toBe(FAILED);
            expect(output).not.toContain('Installed.');
            if (dir !== 'etc/logrotate.d') expect(fs.readFileSync(cronFile(), 'utf8')).toBe(content(v1, 'ops/crontab'));
            expect(run(v3).status).toBe(0);
            expectInstalled(v3);
        });

        it('ends with an error when it cannot save the copy of files that are already right', () => {
            install();
            fs.rmSync(savedDir(), { recursive: true });
            const { status, output } = readOnly(savedDir(), () => install());
            expect(status).toBe(FAILED);
            expect(output).not.toContain('The jobs on the host are the ones');
        });

        // A run that is killed cannot clean up. The stub kills it at each move, before or after the move.
        it.each([1, 2, 3, 4].flatMap(move => [[move, 'before'], [move, 'after']] as const))('is killed at move %i, %s it: each file is whole, and a later version installs', (move, when) => {
            const [v1, v2, v3] = ['v1', 'v2', 'v3'].map(checkout);
            expect(run(v1).status).toBe(0);
            const bin = path.join(work, 'bin');
            fs.mkdirSync(bin);
            fs.writeFileSync(path.join(bin, 'mv'), `#!/usr/bin/env bash
echo >>"${work}/moves"
last=$(($(wc -l <"${work}/moves") == ${move}))
if ((last)) && [ ${when} = before ]; then kill -9 $PPID; exit 1; fi
PATH=\${PATH#*:} mv "$@"
if ((last)); then kill -9 $PPID; fi
`, { mode: 0o755 });
            expect(run(v2, [], { PATH: `${bin}:${process.env.PATH}` }).signal).toBe('SIGKILL');

            for (const [file, source] of [[cronFile(), 'ops/crontab'], [rotateFile(), 'ops/logrotate.conf']]) {
                expect([content(v1, source), content(v2, source)]).toContain(fs.readFileSync(file, 'utf8'));
                expect(fs.statSync(file).mode & 0o777).toBe(0o644);
                // cron skips a name with a dot. logrotate reads it, also when the dot is the first
                // character, but it skips the endings of its "tabooext" list: .dpkg-new is one.
                const others = fs.readdirSync(path.dirname(file)).filter(name => name !== path.basename(file));
                expect(others.filter(name => !/^[^.].*\.dpkg-new$/.test(name))).toEqual([]);
            }
            expect(run(v3).status).toBe(0);
            expectInstalled(v3);
        });

        it('still stops at an edit that a person made after a run that did not finish', () => {
            const [v1, v2, v3] = ['v1', 'v2', 'v3'].map(checkout);
            run(v1);
            readOnly(path.dirname(cronFile()), () => run(v2));
            const edited = content(v1, 'ops/crontab').replace('0 0,12 * * *', '# paused by hand 0 0,12 * * *');
            fs.writeFileSync(cronFile(), edited);
            expect(run(v3).status).toBe(2);
            expect(fs.readFileSync(cronFile(), 'utf8')).toBe(edited);
        });
    });

    it.each([
        '0 0,12 * * * /root/opencouncil-tasks/scripts/poll-decisions-cron.sh >> /root/x.log 2>&1',
        '*/10 * * * * cd /root/opencouncil-tasks && ./scripts/check-pgsync.sh >> logs/pgsync-check.log 2>&1',
        '0 */4 * * * cd ~/opencouncil-tasks; scripts/check-wal.sh',
    ])('refuses while root\'s crontab still runs an old entry: %s', (entry) => {
        fs.writeFileSync(path.join(host, 'root-crontab'), `# a comment\n${entry}\n`);
        const { status, output } = install();
        expect(status).toBe(2);
        expect(output).toContain(entry);
        expect(fs.existsSync(cronFile())).toBe(false);
    });

    it('does not mind the other entries of root\'s crontab', () => {
        fs.writeFileSync(path.join(host, 'root-crontab'), '# */15 * * * * /root/opencouncil-tasks/scripts/poll-livestreams-cron.sh\n0 2 * * * /root/other.sh\n');
        expect(install().status).toBe(0);
    });
});

describe('ops/crontab', () => {
    // Every line that is not empty, a comment or a variable has to be a job, so that a wrong line fails here:
    // cron ignores the whole file for it. A comment that holds run-job.sh is a job that is off. It gets the
    // same check, because a person switches it on when they remove the "#".
    const jobs = crontab.split('\n')
        .map(line => (line.includes('run-job.sh') ? line.replace(/^[ \t]*#[# \t]*/, '') : line))
        .filter(line => !/^[ \t]*(#|$)/.test(line) && !/^[A-Z_]+=.*$/.test(line));

    const FORM = /^((?:\S+[ \t]+){5})root[ \t]+cd \$APP_DIR && (\.\/scripts\/run-job\.sh ([\w-]+)(?: --[a-z]+ (?:[1-9]\d*|"[\d ]+"))*) -- (\S.*)$/;
    const parse = (line: string) => {
        const [, times = '', runner = '', name = '', command = ''] = line.match(FORM) ?? [];
        return { times: times.trim().split(/[ \t]+/), runner, name, command };
    };

    const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
    const isTime = (field: string, [min, max]: number[]) => field.split(',').every(part => {
        const match = part.match(/^(?:(?:\*|(\d+)-(\d+))(?:\/(\d+))?|(\d+))$/);
        if (!match) return false;
        const [from, to, step, value] = match.slice(1).map(text => (text === undefined ? undefined : Number(text)));
        const inRange = [from, to, value].every(n => n === undefined || (n >= min && n <= max));
        return inRange && (from ?? min) <= (to ?? max) && (step === undefined || (step >= 1 && step <= max));
    });

    it.each(jobs)('has the full form of a job, with times that cron takes: %s', (line) => {
        expect(line).toMatch(FORM);
        expect(parse(line).times.filter((field, i) => !isTime(field, RANGES[i]))).toEqual([]);
    });

    it.each(jobs)('has a name and options that run-job.sh takes: %s', (line) => {
        expect(line).toMatch(FORM);
        const { status, stderr } = spawnSync('bash', ['-c', `cd $APP_DIR && ${parse(line).runner} -- true`], {
            env: { ...process.env, APP_DIR: REPO, ENV_FILE: '/dev/null', JOBS_DIR: host, ALERT_WEBHOOK_URL: '' }, encoding: 'utf8',
        });
        expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    });

    it('gives every job its own name', () => {
        const names = jobs.map(line => parse(line).name);
        expect(new Set(names).size).toBe(names.length);
        expect(names).toContain('poll-livestreams');
    });

    it('names only scripts that exist and can run', () => {
        for (const script of jobs.flatMap(line => parse(line).command.match(/\S*scripts\/\S*/g) ?? [])) {
            expect(() => fs.accessSync(path.join(REPO, script), fs.constants.X_OK), script).not.toThrow();
        }
    });

    it('has nothing that cron reads in its own way: a % starts the input, and the last line needs an end', () => {
        expect(jobs.join('\n')).not.toContain('%');
        expect(crontab.endsWith('\n')).toBe(true);
    });
});

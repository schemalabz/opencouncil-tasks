import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-docker-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// Docker is a stub that writes its arguments down: a real prune would act on this machine.
const calls = (...args: string[]) => {
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    return execFileSync(path.join(REPO, 'scripts/prune-docker.sh'), args, { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).trim().split('\n');
};

it('leaves the images with the label of the Dockerfile, which /rollback needs', () => {
    const label = fs.readFileSync(path.join(REPO, 'Dockerfile'), 'utf8').match(/^LABEL (gr\.opencouncil\.[\w.]+)=/m)?.[1];
    expect(label).toBeDefined();
    // Every prune that can remove an image with a tag.
    const all = calls().filter(call => /^(system|image) prune .*-\w*a/.test(call));
    expect(all).toHaveLength(1);
    expect(all[0]).toContain(`--filter label!=${label}`);
});

it('removes only what is older than the age, and never a volume', () => {
    for (const call of calls()) expect(call).toContain('--filter until=168h');
    for (const call of calls('5s')) expect(call).toContain('--filter until=5s');
    expect(calls().join('\n')).not.toMatch(/volume/);
});

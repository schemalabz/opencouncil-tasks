import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTask, type RunStep } from './defineTask.js';
import { newTaskControl, runWithTaskControl } from '../lib/taskControl.js';

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

const STEPS = {
    download: { label: 'Download' },
    read: { label: 'Read', unit: 'pages' },
    upload: { label: 'Upload' },
};
type Step = RunStep<keyof typeof STEPS>;

/** Runs the work to its end on the fake clock, and gives the reports as text. */
async function reports(work: (step: Step) => Promise<unknown>): Promise<string[]> {
    const onProgress = vi.fn();
    const done = defineTask(STEPS, (_: object, step) => work(step))({}, onProgress);
    done.catch(() => { });
    await vi.runAllTimersAsync();
    await done;
    return onProgress.mock.calls.map(([stage, percent]) => `${stage} | ${Math.round(percent)}%`);
}

describe('a step that fails when nobody waits for it', () => {
    /** Runs a task whose main step fails first and its side step after it, and gives what reached the process. */
    async function failBeside(control = newTaskControl('t1'), afterEnd = () => { }) {
        const unhandled = vi.fn();
        const log = vi.spyOn(console, 'error').mockImplementation(() => { });
        process.on('unhandledRejection', unhandled);
        try {
            const task = defineTask(STEPS, async (_: object, step) => {
                const upload = step('upload', async () => { await sleep(20); throw new Error('storage is full'); });
                await step('read', async () => { await sleep(5); throw new Error('no text'); });
                await upload;
            });
            const error = await runWithTaskControl(control, () => task({}, () => { })).catch((e: Error) => e.message);
            afterEnd();
            await sleep(40);
            return { error, unhandled: unhandled.mock.calls, logged: log.mock.calls.map(args => args.map(String).join(' ')) };
        } finally {
            process.off('unhandledRejection', unhandled);
            log.mockRestore();
        }
    }

    it('does not end the process, and leaves a line in the log', async () => {
        const seen = await failBeside();
        expect(seen).toMatchObject({ error: 'no text', unhandled: [] });
        expect(seen.logged).toEqual([expect.stringMatching(/"Upload".*storage is full/)]);
    });

    it('logs nothing for a cancelled task', async () => {
        const control = newTaskControl('t1');
        expect(await failBeside(control, () => control.cancel.abort())).toEqual({ error: 'no text', unhandled: [], logged: [] });
    });

    it('still gives its error to the task that waits for it', async () => {
        const task = defineTask(STEPS, async (_: object, step) => {
            const upload = step('upload', async () => { throw new Error('storage is full'); });
            await step('read', () => sleep(5));
            await upload;
        });
        await expect(task({}, () => { })).rejects.toThrow('storage is full');
    });
});

describe('defineTask', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('reports the step, its count and its own percent', async () => {
        expect(await reports(async step => {
            await step('download', () => sleep(10_000));
            await step('read', async count => { count(0, 4); await sleep(10_000); count(2, 4); await sleep(10_000); });
        })).toEqual([
            'Step 1 of 3: Download | 0%',
            'Step 2 of 3: Read (0 of 4 pages) | 0%',
            'Step 2 of 3: Read (2 of 4 pages) | 50%',
        ]);
    });

    it('counts in percent only when the step names no unit', async () => {
        expect(await reports(step => step('download', async count => { count(43, 100); await sleep(10_000); count(80, 100); await sleep(10_000); })))
            .toEqual(['Step 1 of 3: Download | 43%', 'Step 1 of 3: Download | 80%']);
    });

    it('sends the latest count after a burst, not the first one', async () => {
        const seen = await reports(step => step('read', async count => {
            await sleep(100);
            for (let i = 1; i <= 17; i++) { count(i, 20); await sleep(200); }
            await sleep(8 * 60_000);
        }));
        expect(seen).toEqual(['Step 2 of 3: Read | 0%', 'Step 2 of 3: Read (17 of 20 pages) | 85%']);
    });

    it('shows a step that runs beside the others only when it is the last one left', async () => {
        expect(await reports(async step => {
            const download = step('download', () => sleep(5_000));
            const upload = step('upload', () => sleep(60_000));
            await download;
            await sleep(500);
            await step('read', () => sleep(5_000));
            await upload;
        })).toEqual(['Step 1 of 3: Download | 0%', 'Step 2 of 3: Read | 0%', 'Step 3 of 3: Upload | 0%']);
    });

    it('shows a step again when it runs again', async () => {
        expect(await reports(async step => {
            await step('read', () => sleep(5_000));
            await step('download', () => sleep(5_000));
            await step('read', () => sleep(5_000));
        })).toEqual(['Step 2 of 3: Read | 0%', 'Step 1 of 3: Download | 0%', 'Step 2 of 3: Read | 0%']);
    });

    it('reports nothing after the task failed, while a step beside it still runs', async () => {
        const onProgress = vi.fn();
        let reportsAtEnd = -1;
        const task = defineTask(STEPS, async (_: object, step) => {
            void step('upload', async count => { await sleep(60_000); count(1, 2); await sleep(60_000); });
            await step('download', async () => { await sleep(5_000); throw new Error('no video'); });
        });
        const failed = task({}, onProgress).catch((e: Error) => { reportsAtEnd = onProgress.mock.calls.length; return e; });
        await vi.runAllTimersAsync();

        expect((await failed as Error).message).toBe('no video');
        expect(onProgress).toHaveBeenCalledTimes(reportsAtEnd);
    });

    it.each(['a count', 'the next step'])('stops a cancelled task at %s', async (checkpoint) => {
        const control = newTaskControl('t1');
        const reached = vi.fn();
        const task = defineTask(STEPS, async (_: object, step) => {
            await step('read', async count => { await sleep(5_000); if (checkpoint === 'a count') count(1, 2); });
            await step('upload', async () => { reached(); });
        });
        const run = runWithTaskControl(control, () => task({}, () => { }));
        run.catch(() => { });
        await vi.advanceTimersByTimeAsync(1_000);
        control.cancel.abort();
        await vi.runAllTimersAsync();

        await expect(run).rejects.toThrow('Task t1 cancelled');
        expect(reached).not.toHaveBeenCalled();
    });

    it('ends as cancelled when the cancel comes after its last step', async () => {
        const control = newTaskControl('t1');
        const task = defineTask(STEPS, async (_: object, step) => {
            await step('upload', async () => { });
            control.cancel.abort();
            return 'uploaded';
        });
        await expect(runWithTaskControl(control, () => task({}, () => { }))).rejects.toThrow('Task t1 cancelled');
    });

    it('survives a progress callback that throws from its timer', async () => {
        const task = defineTask(STEPS, (_: object, step) => step('read', async () => { await sleep(5_000); return 'read'; }));
        const run = task({}, () => { throw new Error('cancelled'); });
        await vi.runAllTimersAsync();
        await expect(run).resolves.toBe('read');
    });
});

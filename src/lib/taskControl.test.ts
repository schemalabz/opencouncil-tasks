import { EventEmitter, getEventListeners, getMaxListeners } from 'node:events';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { listenerWarnings, startHangingApi } from './cancelFixtures.js';
import {
    TaskCancelledError,
    abortableSleep,
    getTaskControl,
    newTaskControl,
    runWithTaskControl,
    throwIfCancelled,
    withTimeoutAndCancel,
} from './taskControl.js';

describe('taskControl context', () => {

    it('getTaskControl returns undefined outside a task run (CLI/test behavior)', () => {
        expect(getTaskControl()).toBeUndefined();
    });

    it('propagates the control through async boundaries', async () => {
        const control = newTaskControl('task_1');
        await runWithTaskControl(control, async () => {
            await new Promise(resolve => setTimeout(resolve, 1));
            expect(getTaskControl()).toBe(control);
            expect(getTaskControl()!.taskId).toBe('task_1');
        });
    });

    it('throwIfCancelled is a no-op when not cancelled or outside a task', () => {
        expect(() => throwIfCancelled()).not.toThrow();
    });

    it('throwIfCancelled throws TaskCancelledError after cancel aborts', async () => {
        const control = newTaskControl('task_2');
        control.cancel.abort();
        await runWithTaskControl(control, async () => {
            expect(() => throwIfCancelled()).toThrow(TaskCancelledError);
        });
    });

    it('throwIfCancelled is a no-op inside a run that has not been cancelled', async () => {
        const control = newTaskControl('task_3');
        await runWithTaskControl(control, async () => {
            expect(() => throwIfCancelled()).not.toThrow();
        });
    });
});

describe('the listener limit of the cancel signal', () => {
    const waitsOn = (signal: AbortSignal, stop: () => void) => listenerWarnings(async () => {
        const waits = Array.from({ length: 12 }, () => abortableSleep(10_000, signal));
        stop();
        await Promise.all(waits);
    });

    it('lets many waits of one task listen without a leak warning', async () => {
        const { cancel } = newTaskControl('task');
        expect(await waitsOn(cancel.signal, () => cancel.abort())).toEqual([]);
    });

    it('stays at the default for every other signal and emitter', async () => {
        newTaskControl('task');
        const other = new AbortController();
        expect(getMaxListeners(new EventEmitter())).toBe(10);
        expect(await waitsOn(other.signal, () => other.abort())).toHaveLength(1);
    });
});

describe('abortableSleep', () => {

    it('resolves early when the signal aborts mid-sleep', async () => {
        const controller = new AbortController();
        const start = Date.now();
        const sleep = abortableSleep(10_000, controller.signal);
        controller.abort();
        await sleep;
        expect(Date.now() - start).toBeLessThan(1000);
    });

    it('resolves immediately for an already-aborted signal', async () => {
        const controller = new AbortController();
        controller.abort();
        await abortableSleep(10_000, controller.signal); // must not hang
    });

    it('sleeps normally without a signal', async () => {
        const start = Date.now();
        await abortableSleep(20);
        expect(Date.now() - start).toBeGreaterThanOrEqual(15);
    });
});

describe('withTimeoutAndCancel', () => {
    let api: Awaited<ReturnType<typeof startHangingApi>>;
    beforeEach(async () => { api = await startHangingApi(); });
    afterEach(async () => { await api.close(); });

    const request = (signal: AbortSignal) => fetch(api.url, { signal }).then(response => response.text());

    it('ends the request at its time limit, also after a garbage collection', async () => {
        setFlagsFromString('--expose_gc');
        const collect = setInterval(runInNewContext('gc') as () => void, 20);
        try {
            const result = runWithTaskControl(newTaskControl('task'), () => withTimeoutAndCancel(200, request)).catch((e: unknown) => e);
            const outcome = await Promise.race([result, new Promise(resolve => setTimeout(resolve, 2000, 'still open'))]);
            expect(outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
            clearInterval(collect);
        }
    });

    it('applies the time limit outside a task', async () => {
        await expect(withTimeoutAndCancel(50, request)).rejects.toMatchObject({ name: 'TimeoutError' });
    });

    it('ends the request when the task is cancelled, and starts none after that', async () => {
        const control = newTaskControl('task');
        await runWithTaskControl(control, async () => {
            const result = expect(withTimeoutAndCancel(60_000, request)).rejects.toBeInstanceOf(TaskCancelledError);
            await vi.waitFor(() => expect(api.seen).toHaveLength(1));
            control.cancel.abort();
            await result;

            const next = vi.fn(request);
            await expect(withTimeoutAndCancel(60_000, next)).rejects.toBeInstanceOf(TaskCancelledError);
            expect(next).not.toHaveBeenCalled();
        });
    });

    it('leaves no listener on the task after the request', async () => {
        const control = newTaskControl('task');
        await runWithTaskControl(control, () => withTimeoutAndCancel(60_000, async () => 'done'));
        expect(getEventListeners(control.cancel.signal, 'abort')).toHaveLength(0);
    });
});

describe('waitUntilCancelled', () => {
    it('takes the later failure of the work when the task is already cancelled', async () => {
        const { newTaskControl, runWithTaskControl, waitUntilCancelled } = await import('./taskControl.js');
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            const control = newTaskControl('t');
            control.cancel.abort();
            const work = () => new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('late')), 20); });
            await expect(runWithTaskControl(control, () => waitUntilCancelled(work()))).rejects.toMatchObject({ name: 'TaskCancelledError' });
            await new Promise(resolve => setTimeout(resolve, 60));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('ends the wait of the cancelled task and not the shared work, and leaves no listener', async () => {
        const { newTaskControl, runWithTaskControl, waitUntilCancelled } = await import('./taskControl.js');
        let finish!: (value: string) => void;
        const shared = new Promise<string>(resolve => { finish = resolve; });
        const [cancelled, other] = [newTaskControl('a'), newTaskControl('b')];

        const first = runWithTaskControl(cancelled, () => waitUntilCancelled(shared));
        const second = runWithTaskControl(other, () => waitUntilCancelled(shared));
        cancelled.cancel.abort();

        await expect(first).rejects.toMatchObject({ name: 'TaskCancelledError' });
        finish('done');
        await expect(second).resolves.toBe('done');
        await expect(waitUntilCancelled(shared)).resolves.toBe('done');
        for (const control of [cancelled, other]) expect(getEventListeners(control.cancel.signal, 'abort')).toEqual([]);
    });
});

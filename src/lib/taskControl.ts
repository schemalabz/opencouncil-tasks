import { AsyncLocalStorage } from 'node:async_hooks';
import { setMaxListeners } from 'node:events';

/**
 * Cooperative cancellation & LLM-mode control for a running task.
 *
 * TaskManager creates one TaskControl per task and establishes it via
 * AsyncLocalStorage (same pattern as runWithTaskTrace), so shared primitives
 * (ai.ts poll loops, SDK calls) can observe cancellation without any
 * parameter threading. Outside a managed task run (CLI, tests) there is no
 * store and every accessor degrades to a no-op.
 */

export class TaskCancelledError extends Error {
    constructor(message = 'Task cancelled') {
        super(message);
        this.name = 'TaskCancelledError';
    }
}

export type LlmMode = 'batch' | 'streaming';

/** The Batch API halves token cost but queues for minutes to hours, so it is off unless BATCH_FIRST=true. */
export function batchFirstEnabled(): boolean {
    return process.env.BATCH_FIRST === 'true';
}

export type TaskControl = {
    taskId: string;
    /** Aborted when the task is cancelled — terminal. */
    cancel: AbortController;
    /** Aborted when the task is promoted out of the Batch API — wakes the poll loop. */
    promote: AbortController;
    /** Once 'streaming', aiChat skips the Batch API for the rest of the task. */
    llmMode: LlmMode;
};

const storage = new AsyncLocalStorage<TaskControl | undefined>();

export function newTaskControl(taskId: string): TaskControl {
    const cancel = new AbortController();
    // Each open wait of the task listens to this one signal, so more than Node's default of 10 is no leak.
    setMaxListeners(0, cancel.signal);
    return { taskId, cancel, promote: new AbortController(), llmMode: 'batch' };
}

export function runWithTaskControl<R>(control: TaskControl, fn: () => Promise<R>): Promise<R> {
    return storage.run(control, fn);
}

export function getTaskControl(): TaskControl | undefined {
    return storage.getStore();
}

/**
 * A cancel landing mid-SDK-call surfaces as APIUserAbortError, not
 * TaskCancelledError, so the aborted signal — not the error type — is the
 * authoritative marker.
 *
 * Callers outside the AsyncLocalStorage scope (TaskManager catches after
 * runWithTaskControl has returned) must pass their control explicitly.
 */
export function isCancellation(error: unknown, control: TaskControl | undefined = getTaskControl()): boolean {
    return error instanceof TaskCancelledError || Boolean(control?.cancel.signal.aborted);
}

export function throwIfCancelled(): void {
    const control = getTaskControl();
    if (control?.cancel.signal.aborted) {
        throw new TaskCancelledError(`Task ${control.taskId} cancelled`);
    }
}

/**
 * Sleep that wakes early (resolves, does not reject) when the signal aborts.
 * Callers decide what an early wake means — see executeBatch.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal?.aborted) return resolve();
        const done = () => {
            signal?.removeEventListener('abort', done);
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
    });
}

/**
 * Runs an HTTP request with a time limit, and ends it at once when the current task is
 * cancelled. The request passes the signal to fetch, and must read the body before it
 * returns: neither the limit nor the cancel reaches it after that.
 *
 * A cancel rejects with TaskCancelledError, the time limit with a TimeoutError.
 */
export async function withTimeoutAndCancel<T>(timeoutMs: number, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    throwIfCancelled();
    const cancelSignal = getTaskControl()?.cancel.signal;
    // Not AbortSignal.any([AbortSignal.timeout(timeoutMs), cancelSignal]): on Node 20 the
    // timeout signal can be garbage collected there, and the time limit then never fires.
    const controller = new AbortController();
    const onCancel = () => controller.abort(new TaskCancelledError('Task cancelled during a request'));
    const timer = setTimeout(
        () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
        timeoutMs,
    );
    cancelSignal?.addEventListener('abort', onCancel, { once: true });
    try {
        return await request(controller.signal);
    } finally {
        clearTimeout(timer);
        cancelSignal?.removeEventListener('abort', onCancel);
    }
}

/**
 * Waits for work that other tasks can share, or that has a time limit of its own. A cancel
 * of the current task ends the wait at once, with TaskCancelledError, and not the work.
 */
export async function waitUntilCancelled<T>(work: Promise<T>): Promise<T> {
    // The work has started, so its failure must have a listener, also when nobody waits for it
    work.catch(() => { });
    throwIfCancelled();
    const cancelSignal = getTaskControl()?.cancel.signal;
    if (!cancelSignal) return work;
    let onCancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        onCancel = () => reject(new TaskCancelledError('Task cancelled during a wait'));
        cancelSignal.addEventListener('abort', onCancel, { once: true });
    });
    try {
        return await Promise.race([work, cancelled]);
    } finally {
        cancelSignal.removeEventListener('abort', onCancel);
    }
}

/** Runs work that outlives the current task because other tasks share it: a cancel of this task does not reach it. */
export function outsideTask<R>(fn: () => R): R {
    return storage.run(undefined, fn);
}

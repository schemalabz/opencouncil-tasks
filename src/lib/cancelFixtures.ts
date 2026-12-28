import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';
import type { Task } from '../tasks/pipeline.js';
import { TaskManager } from './TaskManager.js';

/** The callbacks of each task, by its callback URL: tasks that run together share one global fetch. */
const callbacksByUrl = new Map<string, any[]>();

const realFetch = globalThis.fetch;

/** An API on 127.0.0.1 that holds each request open until the test answers it. */
export async function startHangingApi() {
    const open: http.ServerResponse[] = [];
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
            seen.push(body);
            open.push(res);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        /** The body of each request, in the order of arrival. */
        seen,
        /** The response of each request, in the same order. */
        open,
        close: () => new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        }),
    };
}

/**
 * Starts a task through a TaskManager. The global fetch then collects the task's callbacks,
 * and sends every other request to `api`.
 */
export function startTask<Args, Ret>(task: Task<Args, Ret>, input: Args, api: (init?: RequestInit) => Promise<Response> = () => Promise.reject(new Error('no request expected'))) {
    const callbackUrl = `http://callback.invalid/${callbacksByUrl.size}`;
    const callbacks: any[] = [];
    callbacksByUrl.set(callbackUrl, callbacks);
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
        const received = callbacksByUrl.get(String(url));
        if (!received) return api(init);
        received.push(JSON.parse(String(init?.body)));
        return new Response('ok');
    });
    const manager = new TaskManager(1);
    const { taskId, completion } = manager.runTaskWithCallback(task, input, callbackUrl, 'test');
    return {
        completion,
        /** The last callback, or undefined when the task does not end within the time. */
        cancel: async (withinMs = 500): Promise<any> => {
            manager.cancelTask(taskId);
            const ended = await Promise.race([
                completion.then(() => true),
                new Promise<false>(resolve => { setTimeout(resolve, withinMs, false); }),
            ]);
            return ended ? callbacks.at(-1) : undefined;
        },
        lastCallback: () => callbacks.at(-1),
    };
}

/** Runs `run`, and returns the leak warnings that Node gave during it. */
export async function listenerWarnings(run: () => Promise<unknown>): Promise<string[]> {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
        if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    try {
        await run();
        // Node emits a warning on a later tick
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        process.off('warning', onWarning);
    }
    return warnings;
}

export const fetchFrom = (url: string) => (init?: RequestInit) => realFetch(url, init);

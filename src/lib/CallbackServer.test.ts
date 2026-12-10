import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { Router } from 'express';
import { CallbackServer } from './CallbackServer.js';

describe('CallbackServer.getCallback', () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
        const router = Router();
        CallbackServer.getInstance(router, '/callback');
        const app = express();
        app.use(express.json());
        app.use('/callback', router);
        server = await new Promise<Server>(resolve => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const callbackId = (url: string) => url.split('/').pop()!;

    it('resolves the promise with the body of a callback that arrives before the timeout', async () => {
        const { callbackPromise, url } = await CallbackServer.getInstance().getCallback<{ status: string }>({ timeoutMinutes: 1 });

        const response = await fetch(`${baseUrl}/${callbackId(url)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' }),
        });

        expect(response.status).toBe(200);
        await expect(callbackPromise).resolves.toEqual({ status: 'succeeded' });
    });

    it('rejects the promise of a caller that awaits it when the callback times out', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { callbackPromise } = await CallbackServer.getInstance().getCallback<unknown>({ timeoutMinutes: 10 });

        const outcome = expect(callbackPromise).rejects.toThrow('Callback timed out');
        await vi.runAllTimersAsync();

        await outcome;
    });

    it('leaves no unhandled rejection when the callback times out and nothing awaits the promise', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            await CallbackServer.getInstance().getCallback<unknown>({ timeoutMinutes: 10 });
            await vi.runAllTimersAsync();
            await new Promise(resolve => setImmediate(resolve));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }

        expect(unhandled).toEqual([]);
    });

    it('answers 404 to a callback that arrives after the timeout', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { url } = await CallbackServer.getInstance().getCallback<unknown>({ timeoutMinutes: 10 });
        await vi.runAllTimersAsync();
        vi.useRealTimers();

        const response = await fetch(`${baseUrl}/${callbackId(url)}`, { method: 'POST' });

        expect(response.status).toBe(404);
    });
});

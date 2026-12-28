import { Router, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { TaskCancelledError, getTaskControl } from './taskControl.js';

dotenv.config();

export class CallbackServer {
    private callbacks: Map<string, (data: any) => void> = new Map();
    // The route is public. The payload comes in the body only, never in a
    // query string, and the id is unguessable (see getCallback).
    private methods = ['POST', 'PUT'];

    public static instance: CallbackServer | null = null;

    public static getInstance(router?: Router, path?: string): CallbackServer {
        if (!CallbackServer.instance) {
            if (!router || !path) {
                throw new Error('Router and path are required');
            }
            CallbackServer.instance = new CallbackServer(router, path);
        }
        return CallbackServer.instance;
    }


    private constructor(private router: Router, private path: string) {
        this.setupRoutes();
    }

    private setupRoutes() {
        this.router.all(`/:callbackId`, (req: Request, res: Response) => {
            const { callbackId } = req.params;

            if (this.methods.includes(req.method) && this.callbacks.has(callbackId)) {
                try {
                    this.callbacks.get(callbackId)?.(req.body);
                    res.status(200).json({ status: 'success' });
                } catch (error) {
                    res.status(400).json({ status: 'error', message: 'Invalid data' });
                }
            } else {
                res.status(404).json({ status: 'error', message: 'Not Found' });
            }
        });
    }

    /** A cancel of the current task ends the wait: the promise rejects and a later callback gets a 404. */
    public async getCallback<T>({ timeoutMinutes }: { timeoutMinutes: number }): Promise<{ callbackPromise: Promise<T>, url: string }> {
        const signal = getTaskControl()?.cancel.signal;
        const callbackId = randomUUID();
        const publicUrl = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || '3000'}`;
        const url = `${publicUrl}${this.path}/${callbackId}`;

        const callbackPromise = new Promise<T>((resolve, reject) => {
            const stopWaiting = () => {
                clearTimeout(timeout);
                signal?.removeEventListener('abort', onAbort);
                this.callbacks.delete(callbackId);
            };
            const onAbort = () => {
                stopWaiting();
                reject(new TaskCancelledError('Cancelled while waiting for a callback'));
            };
            const timeout = setTimeout(() => {
                stopWaiting();
                reject(new Error('Callback timed out'));
            }, timeoutMinutes * 60 * 1000);

            this.callbacks.set(callbackId, (data: T) => {
                stopWaiting();
                resolve(data);
            });

            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
        });
        // A caller can fail before it awaits the promise (a job that did not
        // start), and the timeout then rejects it with nothing to handle it.
        // An unhandled rejection stops the server. An awaiter still gets the rejection.
        callbackPromise.catch(() => undefined);

        return { callbackPromise, url };
    }
}
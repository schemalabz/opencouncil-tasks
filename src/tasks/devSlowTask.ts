import { defineTask } from './defineTask.js';
import { abortableSleep, getTaskControl, throwIfCancelled } from '../lib/taskControl.js';
import { HAIKU_MODEL, aiChat } from '../lib/ai.js';

export type DevSlowTaskArgs = {
    iterations?: number;   // default 30
    sleepMs?: number;      // default 2000
    llmBatchCall?: boolean; // make one real batch-first aiChat call at the end
};

export type DevSlowTaskResult = {
    completedIterations: number;
    llmResult?: string;
    llmMode?: string;
};

/**
 * Dev-only canary for exercising cancellation and batch promotion end-to-end
 * without real workloads: sleeps cooperatively, and optionally makes one tiny
 * real Batch API call that can be promoted to streaming mid-flight.
 */
export const devSlowTask = defineTask({
    sleep: { label: 'Sleep', unit: 'iterations' },
    model: { label: 'Call the model' },
}, async (args: DevSlowTaskArgs, step): Promise<DevSlowTaskResult> => {
    // Bounded so a caller cannot hold a worker slot indefinitely.
    const iterations = Math.min(Math.max(args.iterations ?? 30, 1), 300);
    const sleepMs = Math.min(Math.max(args.sleepMs ?? 2000, 100), 10_000);

    await step('sleep', async count => {
        for (let i = 0; i < iterations; i++) {
            count(i, iterations);
            await abortableSleep(sleepMs, getTaskControl()?.cancel.signal);
            throwIfCancelled();
        }
    });

    let llmResult: string | undefined;
    if (args.llmBatchCall) {
        const response = await step('model', () => aiChat<string>({
            model: HAIKU_MODEL,
            systemPrompt: 'You are terse.',
            userPrompt: 'Say hello in Greek.',
            parseJson: false,
            maxTokens: 100,
            batchFirst: true,
            label: 'devSlowTask',
        }));
        llmResult = response.result;
    }

    return { completedIterations: iterations, llmResult, llmMode: getTaskControl()?.llmMode };
});

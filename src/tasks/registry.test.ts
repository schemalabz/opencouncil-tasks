import { describe, expect, it } from 'vitest';
import { defineTask } from './defineTask.js';
import { TASKS, type RegisteredTask } from './registry.js';

const metadata = { summary: '', description: '' };

describe('the steps of every registered task', () => {
    it.each(Object.entries(TASKS))('%s declares steps that read apart from each other', (_name, { task }) => {
        const labels = task.steps.map(s => s.label);
        expect(labels.length).toBeGreaterThan(0);
        expect(new Set(labels).size).toBe(labels.length);
        // The label starts a line of text: "Step 1 of 5: Read transcript"
        for (const label of labels) expect(label).toMatch(/^[A-Z][^:()]*[a-z]$/);
    });
});

// Checked by `npm run typecheck`, which fails when a line below stops being an error.
describe('what the compiler refuses', () => {
    it('a registered task with no declared steps', () => {
        // @ts-expect-error a plain function declares no steps
        const entry: RegisteredTask = { task: async (_args: object, onProgress: (stage: string, percent: number) => void) => { onProgress('halfway', 0.5); }, metadata };
        expect(entry.task.steps).toBeUndefined();
    });

    it('a task with an empty list of steps', () => {
        // @ts-expect-error a task with no steps would show and record nothing
        const task = defineTask({}, async () => 1);
        expect(task.steps).toEqual([]);
    });

    it('a step that the task did not declare', () => {
        // @ts-expect-error 'write' is not a declared step
        const task = defineTask({ read: { label: 'Read' } }, (_: object, step) => step('write', async () => 1));
        expect(task.steps).toEqual([{ label: 'Read' }]);
    });

    it('a stage text or a percent made by the task', () => {
        // @ts-expect-error a count takes numbers, not a text
        const task = defineTask({ read: { label: 'Read' } }, (_: object, step) => step('read', async count => { count('halfway', 0.5); }));
        expect(task.steps).toHaveLength(1);
    });
});

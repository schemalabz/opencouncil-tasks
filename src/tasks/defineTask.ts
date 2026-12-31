import { isCancellation, throwIfCancelled } from '../lib/taskControl.js';
import { withPhase } from '../lib/telemetry/telemetry.js';
import type { Task } from './pipeline.js';

/** One step of a task. `label` is what an administrator reads; `unit` names what the step counts, in the plural. */
export type StepDef = { label: string; unit?: string };

/**
 * Reports how far the current step is. A step without a `unit` can count anything, such as percent of 100.
 * It throws in a cancelled task. Inside the handler of an event or a stream nothing catches that, so a call there needs a `try`.
 */
export type Count = (done: number, total: number) => void;

/** Runs `work` as the step `key`: it is shown while it runs, and its duration is recorded with the run. */
export type RunStep<K extends string> = <R>(key: K, work: (count: Count) => Promise<R>) => Promise<R>;

/** For a caller that runs a part of a task on its own, such as a CLI command or an eval suite. */
export const untracked: RunStep<string> = (_key, work) => work(() => { });

declare const defined: unique symbol;

/** A task that declares its steps. Only `defineTask` makes one, and the registry accepts nothing else. */
export type DefinedTask<Args, Ret> = Task<Args, Ret> & { steps: readonly StepDef[]; [defined]: true };

const MIN_REPORT_INTERVAL_MS = 5_000;
// Steps that overlap, or that follow each other, change hands for a moment. Reporting that
// moment would flash a step of the background between two steps of the main line.
const STEP_SETTLE_MS = 1_000;

/**
 * A task as an ordered list of steps and the work that runs them. The task cannot write its
 * own progress text or percent: both are made here, so they read the same for every task.
 *
 * Steps can overlap: the first one in the list that runs is the one shown. A step can run
 * more than once, one run after the other: count parallel items inside one run. A step that
 * does not apply to a request is skipped.
 */
export function defineTask<K extends string, Args, Ret>(
    steps: Record<K, StepDef> & ([K] extends [never] ? 'a task needs at least one step' : unknown),
    run: (args: Args, step: RunStep<NoInfer<K>>) => Promise<Ret>,
): DefinedTask<Args, Ret> {
    const keys = Object.keys(steps) as K[];

    const task: Task<Args, Ret> = async (args, onProgress) => {
        const running = new Map<K, { done: number; total: number }>();
        let shown: K | undefined;
        let sentAt = 0;
        let lastStage: string | undefined;
        let timer: NodeJS.Timeout | undefined;
        let ended = false;

        const report = () => {
            timer = undefined;
            const key = keys.find(k => running.has(k));
            if (key === undefined) return;
            const { done, total } = running.get(key)!;
            const { label, unit } = steps[key];
            const counted = unit && total > 0 ? ` (${done} of ${total} ${unit})` : '';
            const stage = `Step ${keys.indexOf(key) + 1} of ${keys.length}: ${label}${counted}`;
            const percent = total > 0 ? Math.min(100, Math.max(0, (done / total) * 100)) : 0;
            shown = key;
            sentAt = Date.now();
            if (`${stage} ${percent}` === lastStage) return;
            lastStage = `${stage} ${percent}`;
            // It throws in a cancelled task, and nothing would catch that in a timer. The task
            // ends by its own checkpoints.
            try { onProgress(stage, percent); } catch { /* see above */ }
        };
        const reportIn = (ms: number) => {
            clearTimeout(timer);
            // A step that runs beside a failed one outlives the task, and its report would bring the task back.
            if (!ended) timer = setTimeout(report, ms);
        };
        const stepChanged = () => reportIn(shown === undefined ? 0 : STEP_SETTLE_MS);

        const runStep: RunStep<K> = async (key, work) => {
            throwIfCancelled();
            running.set(key, { done: 0, total: 0 });
            stepChanged();
            try {
                return await withPhase(steps[key].label, () => work((done, total) => {
                    throwIfCancelled();
                    if (!running.has(key)) return;
                    running.set(key, { done, total });
                    if (key === shown && timer === undefined) reportIn(Math.max(0, sentAt + MIN_REPORT_INTERVAL_MS - Date.now()));
                }));
            } finally {
                running.delete(key);
                stepChanged();
            }
        };
        const step: RunStep<K> = (key, work) => {
            const result = runStep(key, work);
            // When another step fails first, the task ends and nobody awaits this one. Without a
            // handler its failure would then end the process, and the other tasks with it.
            result.catch(error => {
                if (ended && !isCancellation(error)) console.error(`Step "${steps[key].label}" failed after its task ended:`, error);
            });
            return result;
        };

        try {
            const result = await run(args, step);
            // The last wait of a task has no step or count after it to see a cancel.
            throwIfCancelled();
            return result;
        } finally {
            ended = true;
            clearTimeout(timer);
        }
    };

    return Object.assign(task, { steps: keys.map(key => steps[key]) }) as unknown as DefinedTask<Args, Ret>;
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { format } from 'node:util';
import { pino, type Logger } from 'pino';
import { getRunState } from './telemetry/context.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
    return text.replace(ANSI_RE, '');
}

const logFields = new AsyncLocalStorage<Record<string, string>>();

/**
 * Sets the fields of every record logged inside `fn`, its async work included,
 * in place of any fields from outside it. A task carries its trace id and task
 * fields this way from the moment the server accepts it to its last line, which
 * the telemetry run alone does not cover; the next task, started from the end of
 * this one, gets only its own.
 */
export function withLogFields<R>(fields: Record<string, string>, fn: () => R): R {
    return logFields.run(fields, fn);
}

/** `span_id` of the current phase of the task run; the task's own fields come from withLogFields. */
function runFields(): Record<string, string> {
    const phase = getRunState()?.phase;
    return phase ? { span_id: phase.id } : {};
}

/**
 * One JSON line per record on stdout. A log collector reads the lines from the
 * container's output: see docs/logs.md.
 */
export function createLogger(destination: NodeJS.WritableStream = process.stdout): Logger {
    return pino({
        base: undefined,
        timestamp: pino.stdTimeFunctions.isoTime,
        // console.debug printed before the shim, so it still does.
        level: 'debug',
        formatters: { level: label => ({ level: label }) },
        mixin: () => ({ ...logFields.getStore(), ...runFields() }),
    }, destination);
}

const CONSOLE_LEVELS = [['debug', 'debug'], ['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']] as const;

/**
 * The largest exception message, in UTF-8 bytes, that a record repeats as an
 * attribute. The collector cuts only the body, so a larger attribute, such as a
 * provider's whole response in an error, would take a batch of 50 records over
 * the 2 MB request limit of PostHog. The body keeps the message in full.
 */
const MAX_EXCEPTION_MESSAGE_BYTES = 2048;

function exceptionFields(error: Error): Record<string, string> {
    const message = stripAnsi(String(error.message));
    if (Buffer.byteLength(message, 'utf8') > MAX_EXCEPTION_MESSAGE_BYTES) return { 'exception.type': String(error.name) };
    return { 'exception.type': String(error.name), 'exception.message': message };
}

/**
 * Sends every console call through `logger`, so the ~900 existing console
 * calls give structured records without being rewritten. The message is what
 * console would print, colours removed.
 */
export function structureConsole(logger: Logger, target: Console = console): void {
    for (const [method, level] of CONSOLE_LEVELS) {
        target[method] = (...args: unknown[]) => {
            const msg = stripAnsi(format(...args));
            const error = args.find((arg): arg is Error => arg instanceof Error);
            if (error) logger[level](exceptionFields(error), msg);
            else logger[level](msg);
        };
    }
}

/**
 * A JSON record as a line of text, for the copy of stdout in logs/app.log that
 * people read. Returns null for anything that is not a record of this logger.
 */
export function recordAsText(line: string): string | null {
    if (!line.startsWith('{"level":')) return null;
    try {
        const record = JSON.parse(line) as { level?: unknown; msg?: unknown; trace_id?: unknown };
        if (typeof record.level !== 'string' || typeof record.msg !== 'string') return null;
        const trace = typeof record.trace_id === 'string' ? ` [${record.trace_id.slice(0, 8)}]` : '';
        return `${record.level.toUpperCase()}${trace} ${record.msg}\n`;
    } catch {
        return null;
    }
}

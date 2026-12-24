import cp from 'child_process';
import path from 'path';
import { childEnv } from './childEnv.js';
import { ffmpegPath } from './ffmpegPath.js';
import { TaskCancelledError, getTaskControl, throwIfCancelled } from './taskControl.js';

/** A child process that started and then failed. The message never holds the argv: it can carry a URL with a token, or a proxy password. */
export class ChildProcessError extends Error {
    constructor(
        command: string,
        /** Null when a signal stopped the process. */
        readonly code: number | null,
        readonly signal: NodeJS.Signals | null,
        /** Whether the time limit of the call stopped the process. */
        readonly killed: boolean,
        stdout: string,
        stderr: string,
    ) {
        super(`${command} exited with code ${code}${signal ? ` (${signal})` : ''}: ${stderr.slice(-500)}`);
        this.name = 'ChildProcessError';
        // Not enumerable: a logged error would otherwise print the whole output
        Object.defineProperty(this, 'stdout', { value: stdout });
        Object.defineProperty(this, 'stderr', { value: stderr });
    }

    declare readonly stdout: string;
    declare readonly stderr: string;
}

export interface RunChildOptions {
    /** No default: the server's own environment holds its secrets, so each caller decides whether its child gets them (see childEnv). */
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
    /**
     * Stop the children of the process too. For a command that starts its own (yt-dlp
     * runs ffmpeg and deno), which would otherwise outlive it.
     */
    killGroup?: boolean;
    /** Each chunk of stdout and stderr. Runs in a stream handler, so a throw here is an uncaught exception. */
    onOutput?: (chunk: string) => void;
}

/**
 * Runs a command to its end, and stops it at once when the current task is cancelled.
 * Every child process of a task goes through here: a cancel is otherwise seen only at
 * the next progress report, which for a long ffmpeg pass comes after the pass.
 *
 * Settles only after the process is gone, so a caller can remove its partial output.
 */
export async function runChild(bin: string, args: string[], options: RunChildOptions): Promise<{ stdout: string; stderr: string }> {
    throwIfCancelled();
    const cancelSignal = getTaskControl()?.cancel.signal;
    const command = path.basename(bin);

    return new Promise((resolve, reject) => {
        const child = cp.spawn(bin, args, {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: options.env,
            // Makes the child the leader of its own process group
            detached: options.killGroup,
        });

        // SIGKILL: the output is discarded, and a process that is stuck must stop too
        const kill = () => {
            if (options.killGroup && child.pid !== undefined) {
                try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
            } else {
                child.kill('SIGKILL');
            }
        };

        let cancelled = false;
        const onCancel = () => { cancelled = true; kill(); };
        cancelSignal?.addEventListener('abort', onCancel, { once: true });

        let timedOut = false;
        const timer = options.timeoutMs === undefined
            ? undefined
            : setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);

        const release = () => {
            cancelSignal?.removeEventListener('abort', onCancel);
            clearTimeout(timer);
        };

        child.on('error', (err) => {
            release();
            reject(err);
        });

        let stdout = '';
        let stderr = '';
        // Without a free file descriptor, spawn gives a child with no streams, and its error event follows
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; options.onOutput?.(chunk); });
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; options.onOutput?.(chunk); });

        child.on('close', (code, signal) => {
            release();
            if (code === 0) resolve({ stdout, stderr });
            else if (cancelled) reject(new TaskCancelledError(`Task cancelled while ${command} was running`));
            else reject(new ChildProcessError(command, code, signal, timedOut, stdout, stderr));
        });
    });
}

/** Runs ffmpeg as a child of the current task (see runChild), and logs the end of its output when it fails. */
export async function runFfmpeg(args: string[]): Promise<{ stderr: string }> {
    const bin = ffmpegPath();
    console.log(`Executing ffmpeg command: ${bin} ${args.join(' ')}`);
    try {
        return await runChild(bin, args, { env: childEnv() });
    } catch (err) {
        if (err instanceof ChildProcessError) {
            console.error(`FFmpeg process failed with code ${err.code}`);
            console.error(`FFmpeg stdout (last 500 chars): ${err.stdout.slice(-500)}`);
            console.error(`FFmpeg stderr (last 2000 chars): ${err.stderr.slice(-2000)}`);
        }
        throw err;
    }
}

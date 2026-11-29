import { appendFileSync, createWriteStream, statSync, renameSync, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { recordAsText, stripAnsi } from './structuredConsole.js';

const MAX_SIZE = 50 * 1024 * 1024; // 50MB per file
const MAX_FILES = 5; // keep 5 rotated files (~300MB total max)
const ROTATION_CHECK_MS = 60_000;

let stream: WriteStream | undefined;
let logPath: string;

function rotatedPath(i: number): string {
  return `${logPath}.${i}`;
}

function rotate(): void {
  try {
    if (!existsSync(logPath)) return;
    const { size } = statSync(logPath);
    if (size < MAX_SIZE) return;

    const oldStream = stream;

    for (let i = MAX_FILES; i > 1; i--) {
      const from = rotatedPath(i - 1);
      if (existsSync(from)) renameSync(from, rotatedPath(i));
    }
    renameSync(logPath, rotatedPath(1));

    stream = createWriteStream(logPath, { flags: 'a' });
    stream.on('error', () => {});
    oldStream?.end();
  } catch {
    // rotation failure must never crash the app
  }
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${ms}`;
}

/** Where writeToHostLog tried the line: `file` is unset when persistence was never enabled. */
export type HostLogResult = { kept: boolean; file?: string };

/**
 * Writes a line to app.log (in LOG_DIR) only. Stdout and stderr do not get it, so
 * the line stays on the host: the logs service ships the container's output.
 * Resolves kept: true once the write completed, and false when neither the stream
 * nor a synchronous append could write it. A completed write is not an fsync.
 */
export function writeToHostLog(line: string): Promise<HostLogResult> {
  const file = logPath;
  if (!file) return Promise.resolve({ kept: false });
  const record = `${timestamp()} ${line}\n`;
  const target = stream;
  if (!target?.writable) return Promise.resolve(appendToHostLog(file, record));
  return new Promise(resolve => {
    try {
      target.write(record, error => resolve(error ? appendToHostLog(file, record) : { kept: true, file }));
    } catch {
      resolve(appendToHostLog(file, record));
    }
  });
}

// One error closes the stream for good, but the file can still take the line.
function appendToHostLog(file: string, record: string): HostLogResult {
  try {
    appendFileSync(file, record);
    return { kept: true, file };
  } catch {
    return { kept: false, file };
  }
}

export function enableLogPersistence(): void {
  const logDir = process.env.LOG_DIR || './logs';
  logPath = join(logDir, 'app.log');

  let warned = false;
  const warnOnce = (reason: string) => {
    if (warned) return;
    warned = true;
    process.stderr.write(`⚠ Log persistence: ${reason} — logs will only appear in stdout\n`);
  };

  try {
    mkdirSync(logDir, { recursive: true });
  } catch (e) {
    warnOnce(`cannot create ${logDir} (${(e as NodeJS.ErrnoException).code})`);
    return;
  }

  try {
    const opened = createWriteStream(logPath, { flags: 'a' });
    stream = opened;
    opened.on('error', (e) => warnOnce(`cannot write to ${logPath} (${(e as NodeJS.ErrnoException).code ?? e.message})`));
  } catch (e) {
    warnOnce(`cannot open ${logPath} (${(e as NodeJS.ErrnoException).code})`);
    return;
  }

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = function (chunk: string | Uint8Array, ...args: unknown[]): boolean {
    try { stream?.write(`${timestamp()} ${recordAsText(String(chunk)) ?? stripAnsi(String(chunk))}`); } catch {}
    return origStdoutWrite(chunk, ...(args as []));
  } as typeof process.stdout.write;

  process.stderr.write = function (chunk: string | Uint8Array, ...args: unknown[]): boolean {
    try { stream?.write(`${timestamp()} [stderr] ${stripAnsi(String(chunk))}`); } catch {}
    return origStderrWrite(chunk, ...(args as []));
  } as typeof process.stderr.write;

  const timer = setInterval(rotate, ROTATION_CHECK_MS);
  timer.unref();
}

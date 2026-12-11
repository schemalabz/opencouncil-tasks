import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import { createLogger, recordAsText, structureConsole, withLogFields } from './structuredConsole.js';
import { runWithRunState, type RunState } from './telemetry/context.js';

function capture() {
    const lines: string[] = [];
    const destination = new Writable({
        write(chunk, _encoding, done) {
            lines.push(String(chunk));
            done();
        },
    });
    const target = { ...console } as Console;
    structureConsole(createLogger(destination), target);
    return { target, records: () => lines.map(line => JSON.parse(line) as Record<string, unknown>), lines };
}

const state: RunState = {
    run: {
        traceId: '0af7651916cd43dd8448eb211c80319c',
        taskType: 'summarize',
        taskVersion: 7,
        taskId: 't1',
        meeting: 'chania/aug24_2026',
        env: 'development',
        startedAt: '2026-11-23T22:00:00.000Z',
    },
    phase: { id: 'b7ad6b7169203331', name: 'Phase 1', startedAt: '2026-11-23T22:00:01.000Z' },
    phases: [],
    calls: [],
};

describe('structureConsole', () => {
    it('writes one JSON line per call, with the level and the message console would print', () => {
        const { target, records, lines } = capture();

        target.log('Processed %d segments for', 3, { city: 'chania' });
        target.warn('\x1b[33mslow\x1b[39m');

        expect(lines).toHaveLength(2);
        expect(lines.every(line => line.endsWith('\n') && line.indexOf('\n') === line.length - 1)).toBe(true);
        const [info, warn] = records();
        expect(info).toMatchObject({ level: 'info', msg: "Processed 3 segments for { city: 'chania' }" });
        expect(typeof info.time).toBe('string');
        expect(warn).toMatchObject({ level: 'warn', msg: 'slow' });
        expect(info).not.toHaveProperty('trace_id');
    });

    it('adds only the phase of the run: the task fields come from withLogFields', async () => {
        const { target, records } = capture();

        await runWithRunState(state, async () => {
            target.log('inside the run');
        });

        expect(records()[0]).toEqual(expect.objectContaining({ span_id: 'b7ad6b7169203331' }));
        for (const field of ['trace_id', 'task.type', 'task.id', 'meeting']) expect(records()[0]).not.toHaveProperty(field);
    });

    it('adds the fields of withLogFields, also after an await, and the span id inside a phase', async () => {
        const { target, records } = capture();

        await withLogFields({ trace_id: 'aaaa0000aaaa0000aaaa0000aaaa0000', 'task.id': 't1' }, async () => {
            await new Promise(resolve => setTimeout(resolve, 1));
            target.log('before the run');
            await runWithRunState({ ...state, run: { ...state.run, traceId: 'aaaa0000aaaa0000aaaa0000aaaa0000' } }, async () => {
                target.log('in the run');
            });
        });
        target.log('after');

        const [before, inRun, after] = records();
        expect(before).toMatchObject({ trace_id: 'aaaa0000aaaa0000aaaa0000aaaa0000', 'task.id': 't1' });
        expect(before).not.toHaveProperty('span_id');
        expect(inRun).toMatchObject({ trace_id: 'aaaa0000aaaa0000aaaa0000aaaa0000', span_id: 'b7ad6b7169203331' });
        expect(after).not.toHaveProperty('trace_id');
    });

    it('gives a nested scope only its own fields, so a task started at the end of another does not keep its meeting', async () => {
        const { target, records } = capture();

        await withLogFields({ trace_id: 'aaaa0000aaaa0000aaaa0000aaaa0000', meeting: 'chania/aug24_2026' }, async () => {
            await withLogFields({ trace_id: 'bbbb0000bbbb0000bbbb0000bbbb0000' }, async () => {
                target.log('next task');
            });
        });

        expect(records()[0]).toEqual(expect.objectContaining({ trace_id: 'bbbb0000bbbb0000bbbb0000bbbb0000' }));
        expect(records()[0]).not.toHaveProperty('meeting');
    });

    it('keeps console.debug, and an error whose message is not a string', () => {
        const { target, records } = capture();
        const odd = Object.assign(new Error('x'), { message: 42 as unknown as string });

        target.debug('detail');
        target.error('failed:', odd);

        expect(records()[0]).toMatchObject({ level: 'debug', msg: 'detail' });
        expect(records()[1]).toMatchObject({ level: 'error', 'exception.message': '42' });
    });

    it('keeps a stack trace in the one record of its call, and names the exception', () => {
        const { target, records, lines } = capture();

        target.error('Error in task:', new TypeError('bad input'));

        expect(lines).toHaveLength(1);
        const record = records()[0];
        expect(record).toMatchObject({ level: 'error', 'exception.type': 'TypeError', 'exception.message': 'bad input' });
        expect(record.msg).toMatch(/^Error in task: TypeError: bad input\n {4}at /);
    });

    it('keeps an exception message of at most 2 KiB of UTF-8, and leaves a longer one only in msg', () => {
        const { target, records } = capture();
        const short = 'a'.repeat(2048);
        const large = 'b'.repeat(73000);
        // 683 characters of 3 bytes: 2049 bytes in fewer than 2048 characters.
        const multibyte = '€'.repeat(683);

        target.error('short:', new Error(short));
        target.error('large:', new RangeError(large));
        target.error('multibyte:', new Error(multibyte));
        target.error('multibyte that fits:', new Error('€'.repeat(682)));

        const [shortRecord, largeRecord, multibyteRecord, fitsRecord] = records();
        expect(shortRecord).toMatchObject({ 'exception.type': 'Error', 'exception.message': short });
        expect(largeRecord).toMatchObject({ level: 'error', 'exception.type': 'RangeError' });
        expect(largeRecord).not.toHaveProperty('exception.message');
        expect(largeRecord.msg).toContain(large);
        expect(multibyteRecord).toMatchObject({ 'exception.type': 'Error' });
        expect(multibyteRecord).not.toHaveProperty('exception.message');
        expect(multibyteRecord.msg).toContain(multibyte);
        expect(fitsRecord).toMatchObject({ 'exception.message': '€'.repeat(682) });
    });
});

describe('recordAsText', () => {
    it('renders a record as a readable line, with the start of its trace id', () => {
        expect(recordAsText('{"level":"error","time":"2026-11-23T22:00:00.000Z","trace_id":"0af7651916cd43dd8448eb211c80319c","msg":"boom"}\n'))
            .toBe('ERROR [0af76519] boom\n');
        expect(recordAsText('{"level":"info","time":"2026-11-23T22:00:00.000Z","msg":"ok"}\n')).toBe('INFO ok\n');
    });

    it('leaves anything else to be written as it is', () => {
        expect(recordAsText('plain text\n')).toBeNull();
        expect(recordAsText('{"level":"info", broken\n')).toBeNull();
        expect(recordAsText('{"level":3,"msg":"pino default levels"}\n')).toBeNull();
    });
});

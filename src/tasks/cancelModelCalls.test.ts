import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { DiscussionStatus } from '../types.js';
import type { SubjectInProgress, UtteranceStatus } from './summarize/types.js';

// The first test to run also pays for the first import of the modules, which is slow on a loaded machine
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
/** The calls stay open for good, so a cancel that is not seen never ends in this time. */
const CANCEL_WITHIN_MS = 3_000;

let api: Awaited<ReturnType<typeof import('../lib/cancelFixtures.js').startHangingApi>>;
let dir: string;
let failures: string[];

/** The modules must load after the environment is set, and must share one task control. */
const load = async () => ({
    ...(await import('../lib/cancelFixtures.js')),
    ...(await import('../lib/taskControl.js')),
    ...(await import('../lib/subjectEnrichment.js')),
    ...(await import('../utils.js')),
    ...(await import('./summarize/speakerContributions.js')),
    ...(await import('./summarize/subjectDescriptions.js')),
    ...(await import('./utils/decisionPdfExtraction.js')),
    ...(await import('./utils/extractionPipeline.js')),
});
type Modules = Awaited<ReturnType<typeof load>>;

beforeEach(async () => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-model-calls-'));
    vi.stubEnv('DATA_DIR', path.join(dir, 'data'));
    vi.stubEnv('ARCHIVE_URL', `file://${path.join(dir, 'archive')}`);
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('BATCH_FIRST', 'false');
    api = await (await import('../lib/cancelFixtures.js')).startHangingApi();
    vi.stubEnv('ANTHROPIC_BASE_URL', api.url);
    failures = [];
    const record = (...args: unknown[]) => { failures.push(args.map(String).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(() => { });
    vi.spyOn(console, 'error').mockImplementation(record);
    vi.spyOn(console, 'warn').mockImplementation(record);
});

afterEach(async () => {
    await api.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

const subject: SubjectInProgress = {
    id: 'subject-1', type: 'IN_AGENDA', agendaItemIndex: 1, name: 'Ανάπλαση πλατείας', description: 'Phase 1 text',
    topicImportance: 'normal', proximityImportance: 'none', introducedByPersonId: null, locationText: null,
    topicLabel: null, speakerContributions: [], discussedIn: null,
};
const speakers = ['a', 'b', 'c', 'd'];
const transcript = speakers.map((id, i) => ({
    speakerSegmentId: `segment-${id}`, speakerId: id, speakerName: id, speakerParty: null, speakerRole: null, text: 'λόγος',
    utterances: [{ utteranceId: `u-${id}`, text: 'λόγος', startTimestamp: i, endTimestamp: i + 1 }],
}));
const statuses: UtteranceStatus[] = speakers.map(id => ({ utteranceId: `u-${id}`, status: DiscussionStatus.SUBJECT_DISCUSSION, subjectId: subject.id }));

const enrich = ({ enrichSubjectData }: Modules) =>
    enrichSubjectData({ ...subject, agendaItemIndex: 1 }, subject.id, { cityName: 'Αθήνα', date: '2026-01-01' });
const contribute = ({ generateSpeakerContributions, IdCompressor }: Modules) =>
    generateSpeakerContributions(subject, statuses, transcript, new IdCompressor(), 'Δημοτικό Συμβούλιο');
const describeSubjects = ({ writeSubjectDescriptions }: Modules) =>
    writeSubjectDescriptions([subject, { ...subject, id: 'subject-2' }], [...statuses, { ...statuses[0], subjectId: 'subject-2' }], transcript, new Map(), new Map());
const readDecision = ({ extractDecisionFromPdf }: Modules) => extractDecisionFromPdf('http://pdf.invalid/decision.pdf');

const extractDecisions = ({ extractDecisionsFromPdfs }: Modules) => extractDecisionsFromPdfs(
    [{ subjectId: 'subject-1', name: 'Ανάπλαση πλατείας', agendaItemIndex: 1, decision: { pdfUrl: 'http://pdf.invalid/decision.pdf', ada: null, protocolNumber: null } }],
    [{ id: 'person-1', name: 'Μαρία Κωνσταντίνου' }],
    () => { },
);

async function pdfOf(pages: number): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage();
    return doc.save();
}

/** Answers a model call as the streaming API does. */
function answer(index: number, value: unknown): void {
    const events = [
        { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: JSON.stringify(value) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ];
    api.open[index].writeHead(200, { 'content-type': 'text/event-stream' })
        .end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}
const FRONT_READ = {
    decisionExcerpt: 'ΑΠΟΦΑΣΙΖΕΙ ομόφωνα', incomplete: false, closingBlockContinues: false,
    presentMembers: [], absentMembers: [], voteDetails: [], attendanceChanges: [],
};

const LONG_PDF = 12;
/** Few enough pages for one read. */
const SHORT_PDF = 3;

/** Starts `step` as a task, and keeps what the step itself ends with. `pages` is the length of the PDF that it downloads, or 'hangs' for a host that never answers. */
async function start(step: (modules: Modules) => Promise<unknown>, pages: number | 'hangs' = LONG_PDF) {
    const modules = await load();
    const pdf = pages === 'hangs' ? undefined : await pdfOf(pages);
    const outcome: { result?: any; error?: unknown } = {};
    const task = modules.startTask(async () => {
        try {
            outcome.result = await step(modules);
        } catch (error) {
            outcome.error = error;
            throw error;
        }
    }, {}, pdf ? async () => new Response(Buffer.from(pdf)) : modules.fetchFrom(api.url));
    return { ...modules, task, outcome };
}
const callsOpen = (count: number) => vi.waitFor(() => expect(api.seen).toHaveLength(count), 15_000);

/** Answers the calls of summarize until the description of its subject and the web search are open. */
async function openLastPhases(): Promise<void> {
    const held: string[] = [];
    for (let next = 0; held.length < 2; next++) {
        await vi.waitFor(() => expect(api.seen.length).toBeGreaterThan(next), 15_000);
        const body = JSON.parse(api.seen[next]);
        const fields = Object.keys(body.output_config?.format?.schema?.properties ?? {});
        if (fields.includes('segmentSummaries')) answer(next, {
            segmentSummaries: [],
            subjects: [{ id: 's1', type: 'IN_AGENDA', agendaItemIndex: 1, name: subject.name, description: 'd', introducedByPersonId: null, locationText: null, topicLabel: null, discussedIn: null }],
            utteranceStatuses: [...JSON.stringify(body.messages).matchAll(/utteranceId\\+": \\+"([^"\\]+)/g)].map(([, utteranceId]) => ({ utteranceId, status: 'SUBJECT_DISCUSSION', subjectId: 's1' })),
        });
        else if (fields.includes('merges')) answer(next, { merges: [] });
        else if (fields.includes('speakerContributions')) answer(next, { speakerContributions: [] });
        else held.push(fields.join());
    }
    // One of the two is the web search, which asks for no fields
    expect(held.filter(fields => fields === '')).toHaveLength(1);
}

describe('a cancel of the whole summarize', () => {
    it('leaves no failure without a listener, which would end the server, with the descriptions and the web search open', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            const { startTask } = await load();
            const { summarize } = await import('./summarize.js');
            const task = startTask(summarize, {
                callbackUrl: 'http://callback.invalid/summarize', cityName: 'Αθήνα', cityLanguage: 'el', date: '2026-01-01', administrativeBodyName: 'Δημοτικό Συμβούλιο',
                topicLabels: [], requestedSubjects: [], existingSubjects: [], partiesWithPeople: [], people: [], transcript,
            });
            await openLastPhases();

            expect(await task.cancel(CANCEL_WITHIN_MS)).toMatchObject({ status: 'cancelled' });
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});

describe('a cancel during a model call', () => {
    it.each([
        ['the web search', enrich, 1],
        ['the speaker contributions', contribute, 1],
        ['the descriptions', describeSubjects, 2],
    ])('ends %s as a cancel, with no failure in the log', async (_name, step, calls) => {
        const { task, outcome, TaskCancelledError } = await start(step);
        await callsOpen(calls);

        expect(await task.cancel(CANCEL_WITHIN_MS)).toMatchObject({ status: 'cancelled' });
        expect(outcome.result).toBeUndefined();
        expect(outcome.error).toBeInstanceOf(TaskCancelledError);
        expect(failures).toEqual([]);
        expect(api.seen).toHaveLength(calls);
    });

    it('ends the closing read of a decision as a cancel, with no failure in the log', async () => {
        const { task, outcome, TaskCancelledError } = await start(readDecision);
        await callsOpen(1);
        answer(0, FRONT_READ);
        await callsOpen(2);

        expect(await task.cancel(CANCEL_WITHIN_MS)).toMatchObject({ status: 'cancelled' });
        expect(outcome.result).toBeUndefined();
        expect(outcome.error).toBeInstanceOf(TaskCancelledError);
        expect(failures).toEqual([]);
        expect(api.seen).toHaveLength(2);
    });
});

describe('a cancel during the extraction of the decisions of a meeting', () => {
    it('ends the read of a document as a cancel, not as a failed extraction', async () => {
        const { task, outcome, TaskCancelledError } = await start(extractDecisions, SHORT_PDF);
        await callsOpen(1);

        expect(await task.cancel(CANCEL_WITHIN_MS)).toMatchObject({ status: 'cancelled' });
        expect(outcome.result).toBeUndefined();
        expect(outcome.error).toBeInstanceOf(TaskCancelledError);
        expect(failures).toEqual([]);
    });
});

describe('a cancel during the download of a decision PDF', () => {
    it('ends the request at once, and does not count it as a broken connection', async () => {
        const { task, outcome, TaskCancelledError } = await start(readDecision, 'hangs');
        await callsOpen(1);

        expect(await task.cancel(CANCEL_WITHIN_MS)).toMatchObject({ status: 'cancelled' });
        expect(outcome.error).toBeInstanceOf(TaskCancelledError);
        await vi.waitFor(() => expect(api.open[0].destroyed).toBe(true));
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('connection failure'));
        expect(failures).toEqual([]);
        expect(api.seen).toHaveLength(1);
    });
});

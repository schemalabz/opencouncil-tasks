import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IdCompressor } from '../../utils.js';
import { DiscussionStatus } from '../../types.js';
import type { BatchProcessingResult, CompressedTranscript, SubjectInProgress, UtteranceStatus } from './types.js';

/**
 * Mock aiChat with scripted batch responses; the batch loop around it
 * (state carried across batches, id registration, left-out subjects) is
 * the real code.
 */
vi.mock('../../lib/ai.js', () => {
    const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, service_tier: null, inference_geo: null, output_tokens_details: null };
    return {
        aiChat: vi.fn(),
        addUsage: vi.fn((a) => a),
        NO_USAGE,
        classifyTransientError: vi.fn(() => null),
        logToFile: vi.fn(async () => undefined),
    };
});

vi.mock('../../lib/taskControl.js', () => ({
    abortableSleep: vi.fn(async () => undefined),
    batchFirstEnabled: vi.fn(() => false),
    getTaskControl: vi.fn(() => undefined),
    throwIfCancelled: vi.fn(() => undefined),
}));

import { aiChat } from '../../lib/ai.js';
import { processBatchesWithState } from './batchProcessing.js';

const mockAiChat = vi.mocked(aiChat);

// Each segment is ~70K chars and a batch holds 120K, so three segments make three batches.
function transcript(): CompressedTranscript {
    return [1, 2, 3].map(n => ({
        speakerSegmentId: `seg-${n}`,
        speakerId: null,
        speakerName: `Speaker ${n}`,
        speakerParty: null,
        speakerRole: null,
        text: 'x'.repeat(70_000),
        utterances: [{ utteranceId: `utt-${n}`, text: 'x', startTimestamp: n, endTimestamp: n + 1 }],
    })) as unknown as CompressedTranscript;
}

function returned(id: string, name: string, topicImportance: SubjectInProgress['topicImportance'], proximityImportance: SubjectInProgress['proximityImportance'], type: SubjectInProgress['type'] = 'IN_AGENDA'): SubjectInProgress {
    return {
        id, name, type,
        agendaItemIndex: type === 'IN_AGENDA' ? 1 : type,
        description: `Description for ${name}`,
        topicImportance, proximityImportance,
        introducedByPersonId: null, locationText: null, topicLabel: null,
        speakerContributions: [], discussedIn: null,
    };
}

function batchResponse(subjects: SubjectInProgress[], utteranceStatuses: UtteranceStatus[] = []) {
    const result: BatchProcessingResult = { segmentSummaries: [], subjects, utteranceStatuses, meetingProgressSummary: 'progress' } as BatchProcessingResult;
    return { result, usage: {}, maxTokens: 128000, resolvedModel: 'test-model', batchMode: false } as never;
}

function oneBatchTranscript(): CompressedTranscript {
    return [{
        speakerSegmentId: 'seg-1',
        speakerId: null,
        speakerName: 'Speaker 1',
        speakerParty: null,
        speakerRole: null,
        text: 'discussion text',
        utterances: [{ utteranceId: 'utt-1', text: 'hello', startTimestamp: 1, endTimestamp: 2 }],
    }] as unknown as CompressedTranscript;
}

function existingSubject(id: string) {
    return { id, name: 'A', description: 'Agenda text for A', agendaItemIndex: 1, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'normal', proximityImportance: 'none' };
}

function degenerateResponse(subjectId: string) {
    return batchResponse([], [{ utteranceId: 'utt-1', status: DiscussionStatus.SUBJECT_DISCUSSION, subjectId }]);
}

describe('processBatchesWithState and importance', () => {
    beforeEach(() => mockAiChat.mockReset());

    it('announces no subject and keeps the radius of the agenda through the batches', async () => {
        const ids = new IdCompressor();
        const a = ids.addLongId('subject-a');
        const b = ids.addLongId('subject-b');
        const c = ids.addLongId('subject-c');
        const d = ids.addLongId('subject-d');
        const e = ids.addLongId('subject-e');
        const existing = [
            { id: a, name: 'A', description: 'A', agendaItemIndex: 1, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'normal', proximityImportance: 'none' },
            { id: b, name: 'B', description: 'B', agendaItemIndex: 2, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'normal', proximityImportance: 'none' },
            { id: c, name: 'C', description: 'C', agendaItemIndex: 3, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'normal', proximityImportance: 'none' },
            { id: d, name: 'D', description: 'D', agendaItemIndex: 4, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'high', proximityImportance: 'wide' },
            { id: e, name: 'E', description: 'E', agendaItemIndex: 5, introducedByPersonId: null, locationText: null, topicLabel: null, topicImportance: 'normal', proximityImportance: 'none' },
        ];

        mockAiChat
            // Batch 1: A, E, plus a subject the model creates with a temporary id
            .mockResolvedValueOnce(batchResponse([
                returned(a, 'A', 'high', 'wide'),
                returned(e, 'E', 'high', 'none'),
                returned('new-001', 'Announcements', 'normal', 'none', 'BEFORE_AGENDA'),
            ]))
            // Batch 2: A again (new value) and B
            .mockResolvedValueOnce(batchResponse([
                returned(a, 'A', 'normal', 'near'),
                returned(b, 'B', 'high', 'none'),
            ]))
            // Batch 3: C, and E again after batch 2 left it out
            .mockResolvedValueOnce(batchResponse([
                returned(c, 'C', 'normal', 'none'),
                returned(e, 'E', 'normal', 'near'),
            ]));

        const { subjects } = await processBatchesWithState(
            { transcript: transcript(), existingSubjects: existing, cityName: 'City', date: '2026-10-21', topicLabels: [] },
            ids,
            () => {},
        );

        expect(mockAiChat).toHaveBeenCalledTimes(3);
        const importance = Object.fromEntries(subjects.map(s => [s.name, [s.topicImportance, s.proximityImportance]]));
        expect(importance).toEqual({
            A: ['doNotNotify', 'none'],                 // what a batch returns for importance is not read
            B: ['doNotNotify', 'none'],
            C: ['doNotNotify', 'none'],
            D: ['doNotNotify', 'wide'],                 // never returned: the radius of the agenda stays
            E: ['doNotNotify', 'none'],
            Announcements: ['doNotNotify', 'none'],     // created in batch 1 under a temporary id
        });
    });
});

describe('processBatchesWithState and degenerate batches', () => {
    beforeEach(() => mockAiChat.mockReset());

    it('retries a batch that returns no subjects for a discussion and uses the recovered subjects', async () => {
        const ids = new IdCompressor();
        const a = ids.addLongId('subject-a');

        mockAiChat
            .mockResolvedValueOnce(degenerateResponse(a))
            .mockResolvedValueOnce(batchResponse([returned(a, 'A', 'normal', 'none')]));

        const { subjects } = await processBatchesWithState(
            { transcript: oneBatchTranscript(), existingSubjects: [existingSubject(a)], cityName: 'City', date: '2026-10-21', topicLabels: [] },
            ids,
            () => {},
        );

        expect(mockAiChat).toHaveBeenCalledTimes(2);
        expect(subjects.find(s => s.id === a)?.description).toBe('Description for A');
    });

    it('rejects when every attempt returns no subjects for a discussion', async () => {
        const ids = new IdCompressor();
        const a = ids.addLongId('subject-a');

        mockAiChat.mockResolvedValue(degenerateResponse(a));

        await expect(processBatchesWithState(
            { transcript: oneBatchTranscript(), existingSubjects: [existingSubject(a)], cityName: 'City', date: '2026-10-21', topicLabels: [] },
            ids,
            () => {},
        )).rejects.toThrow(/no subjects/i);

        // First attempt plus the three retries the loop allows a failed batch.
        expect(mockAiChat).toHaveBeenCalledTimes(4);
    });

    it('accepts a batch with no subjects and no discussion, keeping the previous subjects', async () => {
        const ids = new IdCompressor();
        const a = ids.addLongId('subject-a');

        mockAiChat.mockResolvedValueOnce(batchResponse([], [{ utteranceId: 'utt-1', status: DiscussionStatus.OTHER, subjectId: null }]));

        const { subjects } = await processBatchesWithState(
            { transcript: oneBatchTranscript(), existingSubjects: [existingSubject(a)], cityName: 'City', date: '2026-10-21', topicLabels: [] },
            ids,
            () => {},
        );

        expect(mockAiChat).toHaveBeenCalledTimes(1);
        expect(subjects.find(s => s.id === a)?.description).toBe('Agenda text for A');
    });
});

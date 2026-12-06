import { describe, expect, it } from 'vitest';
import type { Decision } from '@schemalabs/diavgeia-cli';
import { pairByEnteredNumber } from './pairByEnteredNumber.js';
import type { ReadDecision } from './decisionPartition.js';

const subject = (subjectId: string, enteredDecisionNumber?: string, linked = false) => ({
    subjectId, name: subjectId, agendaItemIndex: 1,
    ...(enteredDecisionNumber ? { enteredDecisionNumber } : {}),
    ...(linked ? { existingDecision: { ada: 'ΑΔΑ-L', decisionTitle: '', pdfUrl: 'https://example.test/l.pdf' } } : {}),
});

const read = (ada: string, decisionNumber: string | null): ReadDecision => ({
    decision: { ada } as Decision,
    reading: { meetingDate: '2026-12-01', decisionNumber, body: null, notADecision: false },
    readStatus: 'ok',
    fromKnown: false,
});

const ids = (pairs: ReturnType<typeof pairByEnteredNumber>) => pairs.map(p => [p.subject.subjectId, p.read.decision.ada]);

describe('pairByEnteredNumber', () => {
    it('pairs a subject with the one document of the session that prints its number', () => {
        const pairs = pairByEnteredNumber(
            [subject('s1', '241'), subject('s2', '242/2026'), subject('s3')],
            [read('A', '242/2026'), read('B', '241/2026'), read('C', '250/2026')],
        );
        expect(ids(pairs)).toEqual([['s1', 'B'], ['s2', 'A']]);
    });

    it('leaves a number that two documents print to the resolver', () => {
        expect(pairByEnteredNumber([subject('s1', '241')], [read('A', '241/2026'), read('B', '241')])).toEqual([]);
    });

    it('leaves a number that two subjects carry to the resolver', () => {
        expect(pairByEnteredNumber([subject('s1', '241'), subject('s2', '241/2026')], [read('A', '241/2026')])).toEqual([]);
    });

    it('does not pair with a document that another subject already holds', () => {
        const holder = { subjectId: 'x', name: 'x', agendaItemIndex: 1, existingDecision: { ada: 'A', decisionTitle: '', pdfUrl: 'https://example.test/a.pdf' } };
        expect(pairByEnteredNumber([holder, subject('s1', '241')], [read('A', '241/2026')])).toEqual([]);
    });

    it('does not pair a linked subject, a document with no number, or another year', () => {
        expect(pairByEnteredNumber(
            [subject('s1', '241', true), subject('s2', '242/2026'), subject('s3', '243')],
            [read('A', '241/2026'), read('B', '242/2025'), read('C', null)],
        )).toEqual([]);
    });
});

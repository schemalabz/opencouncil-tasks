import { describe, expect, it, vi } from 'vitest';

// writeSubjectDescription calls aiChat; the mock returns what the model would write.
vi.mock('../../lib/ai.js', () => {
    const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null };
    return { aiChat: vi.fn(), addUsage: vi.fn((a: unknown) => a), NO_USAGE };
});

import { aiChat } from '../../lib/ai.js';
import { applyWrittenSubjects, sanitizeReferences, subjectFacts, writeSubjectDescription } from './subjectDescriptions.js';
import type { CompressedTranscript, SubjectInProgress } from './types.js';

describe('sanitizeReferences', () => {
    const allowed = { UTTERANCE: new Set(['u1']), PERSON: new Set(['p1']) };

    it('keeps a link to an utterance of the subject', () => {
        expect(sanitizeReferences('Κόστος [300 χιλιάδες](REF:UTTERANCE:u1).', allowed)).toBe('Κόστος [300 χιλιάδες](REF:UTTERANCE:u1).');
    });

    it('keeps the text and drops the link to an utterance of another subject', () => {
        expect(sanitizeReferences('Κόστος [300 χιλιάδες](REF:UTTERANCE:zz).', allowed)).toBe('Κόστος 300 χιλιάδες.');
    });

    it('keeps the text and drops an utterance link whose id is not one id', () => {
        expect(sanitizeReferences('Κόστος [300 χιλιάδες](REF:UTTERANCE:u1 u2).', allowed)).toBe('Κόστος 300 χιλιάδες.');
    });

    it('drops a reference written after a quotation instead of around it', () => {
        expect(sanitizeReferences('Επεσήμανε: «μόνο 5 από 18» (REF:UTTERANCE:u1).', allowed)).toBe('Επεσήμανε: «μόνο 5 από 18».');
    });

    it('leaves the prose after a reference the model did not close', () => {
        expect(sanitizeReferences('Είπε (REF:UTTERANCE:u1 και [ναι](REF:UTTERANCE:u1) μετά.', allowed)).toBe('Είπε (REF:UTTERANCE:u1 και [ναι](REF:UTTERANCE:u1) μετά.');
        expect(sanitizeReferences('Είπε (REF:UTTERANCE:u1\nκαι μετά) όχι.', allowed)).toBe('Είπε (REF:UTTERANCE:u1\nκαι μετά) όχι.');
    });

    it('keeps a link to a person who spoke on the subject', () => {
        expect(sanitizeReferences('Ο κ. [Ένας](REF:PERSON:p1) ζήτησε αναβολή.', allowed)).toBe('Ο κ. [Ένας](REF:PERSON:p1) ζήτησε αναβολή.');
    });

    it('keeps the text and drops a person link that carries a name instead of an id', () => {
        expect(sanitizeReferences('Ο κ. [Ένας](REF:PERSON:Ένας Πλήρης) ζήτησε αναβολή.', allowed)).toBe('Ο κ. Ένας ζήτησε αναβολή.');
    });

    it('keeps the text and drops a link to a person who did not speak on the subject', () => {
        expect(sanitizeReferences('Ο κ. [Άλλος](REF:PERSON:p2) απουσίαζε.', allowed)).toBe('Ο κ. Άλλος απουσίαζε.');
    });

    it('keeps the text and drops a person link whose id carries trailing whitespace', () => {
        expect(sanitizeReferences('[Ένας](REF:PERSON:p1 ) μίλησε.', allowed)).toBe('Ένας μίλησε.');
    });

    it('keeps the text and drops a party link', () => {
        expect(sanitizeReferences('Η [Λαϊκή Συσπείρωση](REF:PARTY:Λαϊκή Συσπείρωση) διαφώνησε.', allowed)).toBe('Η Λαϊκή Συσπείρωση διαφώνησε.');
    });

    it('drops a person reference written after a name instead of around it', () => {
        expect(sanitizeReferences('Ο κ. Ένας (REF:PERSON:Ένας Πλήρης) ζήτησε αναβολή.', allowed)).toBe('Ο κ. Ένας ζήτησε αναβολή.');
    });

    it('keeps the valid one of two person links on one line', () => {
        expect(sanitizeReferences('[Ένας](REF:PERSON:p1) και [Άλλος](REF:PERSON:p2) διαφώνησαν.', allowed)).toBe('[Ένας](REF:PERSON:p1) και Άλλος διαφώνησαν.');
    });

    it('keeps a person link and an utterance link of the subject together, and strips the one it cannot follow', () => {
        expect(sanitizeReferences('Ο [Ένας](REF:PERSON:p1) είπε [«όχι»](REF:UTTERANCE:u1) και [«ναι»](REF:UTTERANCE:u2).', allowed))
            .toBe('Ο [Ένας](REF:PERSON:p1) είπε [«όχι»](REF:UTTERANCE:u1) και «ναι».');
    });

    it('returns an empty string for a description that is only a bare reference', () => {
        expect(sanitizeReferences('(REF:PERSON:p1)', allowed)).toBe('');
    });

    it('drops a bare reference that follows a kept person link', () => {
        expect(sanitizeReferences('[Ένας](REF:PERSON:p1) (REF:UTTERANCE:u1) ζήτησε.', allowed)).toBe('[Ένας](REF:PERSON:p1) ζήτησε.');
    });
});

describe('subjectFacts', () => {
    const subject = { id: 's1', type: 'BEFORE_AGENDA', agendaItemIndex: 'BEFORE_AGENDA', name: 'Α', introducedByPersonId: 'p1', discussedIn: null } as unknown as SubjectInProgress;
    const joined = { ...subject, id: 's2', name: 'Β', discussedIn: 's1' } as SubjectInProgress;
    const transcript = [
        { speakerId: 'p1', speakerName: 'Ένας', speakerRole: 'παλιός ρόλος', speakerParty: 'Παλιά', speakerSegmentId: 'g1', text: '', utterances: [] },
        { speakerId: null, speakerName: 'Επισκέπτης', speakerRole: 'Πρόεδρος συλλόγου', speakerParty: null, speakerSegmentId: 'g2', text: '', utterances: [] },
    ] as CompressedTranscript;
    const said = (speakerId: string | null, speakerName: string) => ({ utteranceId: 'u', text: '', speakerId, speakerName, timestamp: 0 });
    const people = new Map([['p1', { id: 'long', name: 'Ένας Πλήρης', role: 'Αντιδήμαρχος', party: 'Νέα', partyHead: true }]]);

    it('reads a listed speaker from the people of the meeting and a guest from the transcript', () => {
        const facts = subjectFacts(subject, [subject, joined], [said('p1', 'Ένας'), said(null, 'Επισκέπτης'), said('p1', 'Ένας')], transcript, people);
        expect(facts).toEqual({
            introducedBy: 'Ένας Πλήρης',
            jointWith: ['Β'],
            speakers: ['- Ένας (id: p1): Αντιδήμαρχος, Νέα, επικεφαλής της παράταξης', '- Επισκέπτης: Πρόεδρος συλλόγου'],
        });
    });

    it('gives the person id of a speaker the people of the meeting do not list', () => {
        const facts = subjectFacts(subject, [subject], [said('p9', 'Άγνωστος')], transcript, people);
        expect(facts.speakers).toEqual(['- Άγνωστος (id: p9)']);
    });
});

describe('writeSubjectDescription', () => {
    const subject = { id: 's1', type: 'BEFORE_AGENDA', agendaItemIndex: 'BEFORE_AGENDA', name: 'Α', introducedByPersonId: null, discussedIn: null } as unknown as SubjectInProgress;
    const discussion = [
        { utteranceId: 'u1', text: 'όχι', speakerId: 'p1', speakerName: 'Ένας', timestamp: 0 },
        { utteranceId: 'u2', text: 'ναι', speakerId: null, speakerName: 'Επισκέπτης', timestamp: 1 },
    ];
    const people = new Map([['p1', { id: 'long', name: 'Ένας Πλήρης', role: 'Αντιδήμαρχος', party: 'Νέα' }]]);
    const noUsage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null };
    const modelWrote = (description: string) => vi.mocked(aiChat).mockResolvedValueOnce({
        result: { description, topicImportance: 'normal', proximityImportance: 'near', importanceReason: '' },
        usage: noUsage, resolvedModel: 'm', batchMode: false,
    } as never);

    it('links only a speaker of the discussion by person id, never by name or utterance id', async () => {
        modelWrote(' Ο [Ένας](REF:PERSON:p1) και ο [Επισκέπτης](REF:PERSON:Επισκέπτης) διαφώνησαν με τον [Άλλο](REF:PERSON:p2) και τον [Τρίτο](REF:PERSON:u1): [«όχι»](REF:UTTERANCE:u1). ');
        const facts = subjectFacts(subject, [subject], discussion, [], people);
        const { written } = await writeSubjectDescription(subject, discussion, facts);
        expect(written.description).toBe('Ο [Ένας](REF:PERSON:p1) και ο Επισκέπτης διαφώνησαν με τον Άλλο και τον Τρίτο: [«όχι»](REF:UTTERANCE:u1).');
    });

    it('tells the model each speaker id under the list the system prompt names, and offers no party link', async () => {
        modelWrote('x');
        const facts = subjectFacts(subject, [subject], discussion, [], people);
        await writeSubjectDescription(subject, discussion, facts);
        const call = vi.mocked(aiChat).mock.calls.at(-1)![0];
        expect(call.userPrompt).toMatch(/ΟΣΟΙ ΜΙΛΗΣΑΝ[^\n]*REF:PERSON[^\n]*\n- Ένας \(id: p1\): Αντιδήμαρχος, Νέα\n- Επισκέπτης\n/);
        expect(call.systemPrompt).toContain('«ΟΣΟΙ ΜΙΛΗΣΑΝ»');
        expect(call.systemPrompt).toContain('REF:PERSON');
        expect(call.systemPrompt).not.toContain('REF:PARTY');
    });
});

describe('applyWrittenSubjects', () => {
    const subject = (id: string, discussedIn: string | null = null) =>
        ({ id, discussedIn, description: 'πριν', topicImportance: 'normal', proximityImportance: 'near' }) as SubjectInProgress;
    const written = new Map([['s1', { description: 'μετά', topicImportance: 'high' as const, proximityImportance: 'wide' as const, importanceReason: '' }]]);

    it('gives a discussed subject its new description and importance', () => {
        const result = [subject('s1')];
        applyWrittenSubjects(result, result, written);
        expect(result[0]).toMatchObject({ description: 'μετά', topicImportance: 'high', proximityImportance: 'wide' });
    });

    it('gives a subject discussed under another that one\'s importance and leaves its description', () => {
        const result = [subject('s1'), subject('s2', 's1')];
        applyWrittenSubjects(result, result, written);
        expect(result[1]).toMatchObject({ description: 'πριν', topicImportance: 'high', proximityImportance: 'wide' });
    });

    it('does not announce a subject the step wrote nothing for, and keeps its radius', () => {
        const result = [subject('s3')];
        applyWrittenSubjects(result, result, written);
        expect(result[0]).toMatchObject({ description: 'πριν', topicImportance: 'doNotNotify', proximityImportance: 'near' });
    });
});

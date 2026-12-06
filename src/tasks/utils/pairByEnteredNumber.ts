import type { PollDecisionsRequest } from '../../types.js';
import type { ReadDecision } from './decisionPartition.js';
import { sameDecisionNumber } from './decisionNumberCompare.js';

type RequestSubject = PollDecisionsRequest['subjects'][number];

/**
 * The pairs that a decision number settles (opencouncil#1029). A person entered
 * the decision number of a subject that has no document yet. A document that
 * declares this session and prints that number is the subject's document: no
 * title match and no resolver call can say more.
 *
 * A pair holds only when it is the one pair of both sides: the number agrees
 * with exactly one document, and the document's number agrees with exactly one
 * subject. Two candidates on either side prove a wrong entry or a wrong reading,
 * so both stay in the pool for the resolver.
 */
export function pairByEnteredNumber(
    subjects: RequestSubject[],
    inMeeting: ReadDecision[],
): Array<{ subject: RequestSubject; read: ReadDecision }> {
    const numbered = subjects.filter(s => !s.existingDecision && s.enteredDecisionNumber);
    // A document that another subject already holds is not free to pair: the
    // app would record a conflict on every poll, and the subject would never
    // reach the resolver.
    const held = new Set(subjects.flatMap(s => (s.existingDecision?.ada ? [s.existingDecision.ada] : [])));
    const documents = inMeeting.filter(r => r.reading?.decisionNumber && !held.has(r.decision.ada));
    const agree = (s: RequestSubject, r: ReadDecision) => sameDecisionNumber(s.enteredDecisionNumber!, r.reading!.decisionNumber!);
    const pairs: Array<{ subject: RequestSubject; read: ReadDecision }> = [];
    for (const subject of numbered) {
        const docs = documents.filter(r => agree(subject, r));
        if (docs.length !== 1) continue;
        if (numbered.filter(s => agree(s, docs[0])).length !== 1) continue;
        pairs.push({ subject, read: docs[0] });
    }
    return pairs;
}

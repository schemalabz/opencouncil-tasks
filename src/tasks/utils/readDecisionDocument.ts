import Anthropic from '@anthropic-ai/sdk';
import { PDFDocument } from 'pdf-lib';
import { aiChat, ResultWithUsage, NO_USAGE, addUsage, HAIKU_MODEL } from '../../lib/ai.js';
import { downloadPdfAsBuffer, extractPdfPages } from './decisionPdfExtraction.js';
import { withoutCacheReads } from '../../lib/llm/callPolicy.js';
import { DEFAULT_AUTHORITY_TYPE, type AuthorityType } from '../../lib/authority.js';

/**
 * Read a decision document's own statement of which session produced it.
 *
 * Greek municipal decision documents state their session date, session number
 * and Αρ. Απόφασης on page 1. Reading them before matching turns the candidate
 * pool from a date-window guess into an exact partition: the decision names
 * its meeting, so only the subject within that meeting is left to decide
 * (issue #617).
 *
 * A cheap model does the reading — header formats vary too much for patterns,
 * body text contains date-shaped false positives, and scanned documents need
 * OCR, which the model does for free. This reader is deliberately separate
 * from extractDecisionFromPdf: that extracts full content (body, attendance,
 * votes) *after* a decision is matched; this reads only session identity
 * *before* matching. The ordering is the point — they cannot merge.
 */

export interface DecisionReading {
    /** YYYY-MM-DD as printed in the document (city-local). Null when not stated or unreadable. */
    meetingDate: string | null;
    /** The decision's own Αρ. Απόφασης / Πράξη number, e.g. "425/2026" or "206". Never the protocol number. */
    decisionNumber: string | null;
    /** The deliberative body as the document states it, verbatim (e.g. "ΔΗΜΟΤΙΚΗ ΕΠΙΤΡΟΠΗ", "5η Δημοτική Κοινότητα"). */
    body: string | null;
    /** True when the document is not a decision of a deliberative session at all (agenda, invitation, mayoral or service act). */
    notADecision: boolean;
}

/** Page 1 carries the header in every format seen so far; fall back to 3 pages when it does not. */
const PAGE_ATTEMPTS = [1, 3];

const READING_MAX_TOKENS = 1024;

const READING_SCHEMA = {
    type: 'object' as const,
    properties: {
        meetingDate: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        decisionNumber: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        body: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        notADecision: { type: 'boolean' },
    },
    required: ['meetingDate', 'decisionNumber', 'body', 'notADecision'],
    additionalProperties: false,
};

/** The words of the reading prompt that name the kind of the authority: its documents, the act of its head, its bodies. */
const READING_WORDS: Record<AuthorityType, { documents: string; headAct: string; bodyExamples: string; numberLabels: string }> = {
    municipality: {
        documents: 'Greek municipal decision documents',
        headAct: 'a mayoral act (ΑΠΟΦΑΣΗ ΔΗΜΑΡΧΟΥ)',
        bodyExamples: '"ΔΗΜΟΤΙΚΟ ΣΥΜΒΟΥΛΙΟ", "ΔΗΜΟΤΙΚΗ ΕΠΙΤΡΟΠΗ", "ΟΙΚΟΝΟΜΙΚΗ ΕΠΙΤΡΟΠΗ", "5η Δημοτική Κοινότητα", "ΕΠΙΤΡΟΠΗ ΠΟΙΟΤΗΤΑΣ ΖΩΗΣ"',
        numberLabels: 'Αρ. Απόφασης, ΑΡΙΘΜ. ΑΠΟΦ, ΑΡΙΘΜΟΣ ΑΠΟΦΑΣΗΣ, Α.Δ.Σ., ΑΠΟΦΑΣΗ ΑΡΙΘ.',
    },
    region: {
        documents: 'Greek regional decision documents',
        headAct: 'an act of the regional governor (ΑΠΟΦΑΣΗ ΠΕΡΙΦΕΡΕΙΑΡΧΗ)',
        bodyExamples: '"ΠΕΡΙΦΕΡΕΙΑΚΟ ΣΥΜΒΟΥΛΙΟ", "ΠΕΡΙΦΕΡΕΙΑΚΗ ΕΠΙΤΡΟΠΗ", "ΟΙΚΟΝΟΜΙΚΗ ΕΠΙΤΡΟΠΗ", "ΕΠΙΤΡΟΠΗ ΠΕΡΙΒΑΛΛΟΝΤΟΣ ΚΑΙ ΑΝΑΠΤΥΞΗΣ"',
        numberLabels: 'Αρ. Απόφασης, ΑΡΙΘΜ. ΑΠΟΦ, ΑΡΙΘΜΟΣ ΑΠΟΦΑΣΗΣ, ΑΠΟΦΑΣΗ ΑΡΙΘ., "απόφαση: 14/42/30-10-2025" (the first number)',
    },
};

/** The system prompt of the reader of a document's own statement of its session. */
export function readingSystemPrompt(authorityType: AuthorityType = DEFAULT_AUTHORITY_TYPE): string {
    const words = READING_WORDS[authorityType];
    return `You read the opening page(s) of ${words.documents} (ΑΠΟΣΠΑΣΜΑ ΠΡΑΚΤΙΚΟΥ / ΑΠΟΦΑΣΗ / ΠΡΑΞΗ). Extract what the document states about itself:

1. **notADecision** — true when the document is NOT a decision of a deliberative session: an agenda (ΗΜΕΡΗΣΙΑ ΔΙΑΤΑΞΗ), an invitation (ΠΡΟΣΚΛΗΣΗ), ${words.headAct}, a declaratory act (ΔΙΑΠΙΣΤΩΤΙΚΗ ΠΡΑΞΗ), or any other administrative document. When true, every other field is null.
2. **meetingDate** — the date of the session (συνεδρίαση) that PRODUCED this decision, as stated in the header or preamble (e.g. "συνήλθε ... σήμερα την 2α Ιουνίου 2026", "Στα Χανιά, σήμερα την ...", "της 27ης/29-7-2026 Συνεδρίασης", "στις 15 Ιανουαρίου 2024"). Return it as YYYY-MM-DD.
   CRITICAL: the decision body mentions other dates — of laws, contracts, referenced decisions (e.g. "εγκρίνει την 12 Μαρτίου 2019 σύμβαση"). Those are NOT the session date. The document's own issue date is also NOT the session date: the letterhead date, the protocol date (Αρίθμ. Πρωτ.), the "Ημερομηνία έκδοσης", and the digital-signature date all record when the document was issued or published, days after the session. Only return the date the session itself convened. If the session date is not stated, or you cannot tell which date is the session date, return null.
3. **decisionNumber** — the decision's own number, without its label. Labels vary: ${words.numberLabels}, and the ΠΡΑΞΗ family (ΠΡΑΞΗ 1487, ΑΡΙΘΜΟΣ ΠΡΑΞΗΣ, "Η με αριθμό 1487/2026 Πράξη", "Πράξη με αριθμό 93"). Examples: "ΑΡΙΘΜ. ΑΠΟΦ: 123 / 2024" → "123/2024", "Αρ. Απόφασης:206" → "206", "ΠΡΑΞΗ 1487" → "1487". This is NOT the protocol number (ΑΡΙΘΜ. ΠΡΩΤ / Αρ. Πρωτ. / αριθμό πρωτοκόλλου) — never return the protocol number. Null if absent.
4. **body** — the deliberative body that held the session, verbatim as the document names it (e.g. ${words.bodyExamples}). Null when no body is named.

The document may be a scanned image — read it visually. Labels may use Latin lookalike characters (APIΘM. AΠOΦ). Return null for any field you cannot determine with confidence: a null is recoverable, a wrong value is not.`;
}

function nullIfBlank(v: string | null | undefined): string | null {
    const t = (v ?? '').trim();
    return t.length > 0 ? t : null;
}

/**
 * Validate and clean a raw model reading. The date must be a real calendar
 * date in YYYY-MM-DD with a plausible year — anything else becomes null, so a
 * malformed read degrades to "unread" rather than partitioning a decision
 * into a nonsense meeting.
 */
export function normalizeReading(raw: {
    meetingDate?: string | null;
    decisionNumber?: string | null;
    body?: string | null;
    notADecision?: boolean;
}): DecisionReading {
    if (raw.notADecision) {
        return { meetingDate: null, decisionNumber: null, body: null, notADecision: true };
    }
    let meetingDate = nullIfBlank(raw.meetingDate);
    if (meetingDate) {
        const m = meetingDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        const year = m ? Number(m[1]) : 0;
        const roundTrips = () => {
            const d = new Date(`${meetingDate}T00:00:00Z`);
            return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === meetingDate;
        };
        if (!m || year < 1990 || year > 2100 || !roundTrips()) meetingDate = null;
    }
    return {
        meetingDate,
        decisionNumber: nullIfBlank(raw.decisionNumber),
        body: nullIfBlank(raw.body),
        notADecision: false,
    };
}

export async function readDecisionDocument(
    pdfUrl: string,
    opts?: { skipCache?: boolean; authorityType?: AuthorityType },
): Promise<ResultWithUsage<DecisionReading> & { fromCache: boolean }> {
    if (opts?.skipCache) return withoutCacheReads(() => readDecisionDocument(pdfUrl, { authorityType: opts.authorityType }));

    const pdfBuffer = await downloadPdfAsBuffer(pdfUrl);
    const srcDoc = await PDFDocument.load(pdfBuffer);
    const totalPages = srcDoc.getPageCount();

    let totalUsage: Anthropic.Messages.Usage = { ...NO_USAGE };
    let reading: DecisionReading = { meetingDate: null, decisionNumber: null, body: null, notADecision: false };

    for (const attempt of PAGE_ATTEMPTS) {
        const pages = Math.min(attempt, totalPages);
        const base64 = await extractPdfPages(srcDoc, 0, pages);

        const { result: raw, usage } = await aiChat<{
            meetingDate: string | null;
            decisionNumber: string | null;
            body: string | null;
            notADecision: boolean;
        }>({
            systemPrompt: readingSystemPrompt(opts?.authorityType),
            userPrompt: 'Extract what this document states about itself.',
            documentBase64: base64,
            outputFormat: { type: 'json_schema', schema: READING_SCHEMA },
            model: HAIKU_MODEL,
            maxTokens: READING_MAX_TOKENS,
            label: 'decision-reading',
            cache: 'use',
        });

        totalUsage = addUsage(totalUsage, usage);
        reading = normalizeReading(raw);
        if (reading.meetingDate || reading.notADecision || pages >= totalPages) break;
    }

    // A cache hit reports no usage, so a reading that cost nothing came entirely from recordings.
    return { result: reading, usage: totalUsage, fromCache: totalUsage.input_tokens === 0 && totalUsage.output_tokens === 0 };
}

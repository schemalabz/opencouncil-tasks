import { aiChat, addUsage, NO_USAGE, type UsageStats } from "../lib/ai.js";
import { enrichSubjectData, type EnrichmentInput } from "../lib/subjectEnrichment.js";
import { importanceGuidelines } from "../lib/importanceGuidelines.js";
import { authorityTerms, locationTextRule } from "../lib/authority.js";
import { languageDirectiveSuffix } from "../lib/language.js";
import { fetchAgendaDocument, type AgendaDocument } from "../lib/documentConversion.js";
import { loggableUrl } from "./utils/mediaSource.js";
import { AGENDA_ITEM_TITLE_RULES, normalizeAgendaItemTitle } from "../lib/agendaItemTitle.js";
import { meetingRules, MEETING_SCHEMA, markBody, normalizeMeeting, pickMeeting, type MeetingRecordWarningCode, type RawAgendaMeeting } from "../lib/agendaMeetingRecord.js";
import { AgendaMeeting, AgendaMeetingRecord, AuthorityType, CityLanguage, CountryCode, ProcessAgendaRequest, ProcessAgendaResult, Subject, TaskWarning, TopicLabelInfo } from "../types.js";

export type AgendaWarningCode =
    | MeetingRecordWarningCode
    | 'MISSING_AGENDA_ITEM_INDEX'
    | 'MISSING_AGENDA_ITEM_TITLE'
    | 'INCONSISTENT_AGENDA_SECTION'
    | 'PARTIAL_AGENDA_SECTIONS'
    | 'DUPLICATE_AGENDA_ITEM_INDEX';
import { formatTopicLabels } from "../lib/promptUtils.js";
import { defineTask, type RunStep } from "./defineTask.js";
import { generateSubjectUUID, extractMeetingId } from "../utils.js";
import { logMultiPhaseUsage } from "../lib/usageLogging.js";

const SUBJECT_SCHEMA = {
    type: "object",
    properties: {
        name: { type: "string" },
        description: { type: "string" },
        agendaItemTitle: { type: ["string", "null"] },
        agendaItemIndex: { type: ["number", "null"] },
        agendaSectionIndex: { type: ["number", "null"] },
        agendaSectionTitle: { type: ["string", "null"] },
        locationText: { type: ["string", "null"] },
        introducedByPersonId: { type: ["string", "null"] },
        topicLabel: { type: ["string", "null"] },
        topicImportance: { type: "string", enum: ["doNotNotify", "normal", "high"] },
        proximityImportance: { type: "string", enum: ["none", "near", "wide"] },
        importanceReason: { type: "string" },
        meetingIndex: { type: "integer" },
    },
    required: ["name", "description", "agendaItemTitle", "agendaItemIndex", "agendaSectionIndex", "agendaSectionTitle", "locationText", "introducedByPersonId", "topicLabel", "topicImportance", "proximityImportance", "importanceReason", "meetingIndex"],
    additionalProperties: false
};

/** The meetings of the agenda and their subjects, in one reading: which meeting an item belongs to is part of reading it. */
export const AGENDA_EXTRACTION_SCHEMA = {
    type: "object",
    properties: {
        meetings: { type: "array", items: MEETING_SCHEMA },
        subjects: { type: "array", items: SUBJECT_SCHEMA },
    },
    required: ["meetings", "subjects"],
    additionalProperties: false
};

export type AgendaExtraction = {
    extracted: ExtractedSubject[];
    /** Every meeting the agenda calls; each subject's `meetingIndex` points into it. */
    meetings: AgendaMeeting[];
    /** The position in `meetings` of the request's meeting; null when it cannot be told. */
    thisMeeting: number | null;
    meetingRecord: AgendaMeetingRecord | null;
    warnings: TaskWarning<AgendaWarningCode>[];
    extraction: UsageStats;
};

/** Phases 1 and 2: the document and the model's reading of it, normalized. No enrichment. */
export const extractAgenda = async (
    request: Omit<ProcessAgendaRequest, 'callbackUrl'>,
    step: RunStep<'read' | 'extract'>,
    document?: AgendaDocument
): Promise<AgendaExtraction> => {
    const agenda = document ?? await step('read', () => fetchAgenda(request));

    console.log('');
    console.log('📝 PHASE 2: Extraction');

    const result = await step('extract', () => aiChat<{ meetings: RawAgendaMeeting[]; subjects: Omit<ExtractedSubject, "speakerContributions">[] }>({
        model: "claude-opus-4-6",
        label: "agenda-extraction",
        systemPrompt: getSystemPrompt(request.cityLanguage, request.authorityType),
        userPrompt: getUserPrompt(agenda, request),
        documentBase64: agenda.kind === 'pdf' ? agenda.base64 : undefined,
        outputFormat: {
            type: "json_schema",
            schema: AGENDA_EXTRACTION_SCHEMA
        }
    }));

    const meetings = markBody(result.result.meetings.map(normalizeMeeting), request.administrativeBody);
    const picked = pickMeeting(meetings, { time: request.time });
    const extracted = assignMeetings(result.result.subjects, meetings.length, picked.thisMeeting ?? 0);
    separateMeetingSections(extracted, meetings);
    // Sections first: a filled number depends on its section, and the
    // duplicate check depends on both.
    const warnings = normalizeExtractedSections(extracted);
    warnings.push(...fillMissingAgendaIndices(extracted));
    warnings.push(...warnDuplicateAgendaPositions(extracted));
    warnings.push(...normalizeExtractedTitles(extracted));
    warnings.push(...picked.warnings);

    const importanceDist = { doNotNotify: 0, normal: 0, high: 0 };
    let introducerCount = 0;
    let topicCount = 0;
    let locationTextCount = 0;
    let titledCount = 0;
    let sectionedCount = 0;
    for (const s of extracted) {
        importanceDist[s.topicImportance]++;
        if (s.introducedByPersonId) introducerCount++;
        if (s.topicLabel) topicCount++;
        if (s.locationText) locationTextCount++;
        if (s.agendaItemTitle !== null) titledCount++;
        if (s.agendaSectionIndex !== null) sectionedCount++;
    }
    const sectionCount = new Set(extracted.map(s => s.agendaSectionIndex).filter(i => i !== null)).size;

    console.log(`   Extracted ${extracted.length} subjects`);
    console.log(`   Importance: ${importanceDist.high} high, ${importanceDist.normal} normal, ${importanceDist.doNotNotify} doNotNotify`);
    console.log(`   Introducers matched: ${introducerCount}/${extracted.length}`);
    console.log(`   Topics assigned: ${topicCount}/${extracted.length}`);
    console.log(`   Locations found: ${locationTextCount}/${extracted.length}`);
    console.log(`   Agenda item titles kept: ${titledCount}/${extracted.length}`);
    console.log(`   Sections: ${sectionCount} (${sectionedCount}/${extracted.length} subjects sectioned)`);
    const record = picked.record;
    console.log(`   Meetings: ${meetings.length}; this one: kind ${record?.kind ?? '-'}${record?.urgent ? ' (urgent)' : ''}, session ${record?.sessionNumber ?? '-'}, format ${record?.format ?? '-'}`);

    return {
        extracted,
        meetings,
        thisMeeting: picked.thisMeeting,
        meetingRecord: record,
        warnings,
        extraction: { usage: result.usage, resolvedModel: result.resolvedModel, batchMode: result.batchMode },
    };
};

const fetchAgenda = async (request: Pick<ProcessAgendaRequest, 'agendaUrl'>): Promise<AgendaDocument> => {
    if (!request.agendaUrl) {
        throw new Error("Agenda is required");
    }
    console.log('');
    console.log('📄 PHASE 1: Document Download');
    return fetchAgendaDocument(request.agendaUrl);
};

export const processAgenda = defineTask({
    read: { label: 'Read agenda' },
    extract: { label: 'Extract subjects' },
    enrich: { label: 'Enrichment', unit: 'subjects' },
}, async (request: ProcessAgendaRequest, step): Promise<ProcessAgendaResult> => {
    const meetingId = extractMeetingId(request.callbackUrl);

    console.log('═══════════════════════════════════════════════════════════');
    console.log(`🚀 PROCESS AGENDA STARTED [${meetingId}]`);
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`📊 Request Details:`);
    console.log(`   • City: ${request.cityName}`);
    console.log(`   • Date: ${request.date}`);
    console.log(`   • Agenda: ${loggableUrl(request.agendaUrl)}`);
    console.log(`   • People: ${request.people.length}`);
    console.log(`   • Topic labels: ${request.topicLabels.length}`);
    console.log('───────────────────────────────────────────────────────────');

    const { extracted, meetings, thisMeeting, meetingRecord, warnings, extraction } = await extractAgenda(request, step);
    const locationTextCount = extracted.filter(s => s.locationText).length;
    const meetingsInAgenda = meetings.map((m, i) => ({
        ...m,
        subjectCount: extracted.filter(s => s.meetingIndex === i).length,
        isThisMeeting: i === thisMeeting,
    }));

    const usagePhases: ({ label: string } & UsageStats)[] = [
        { label: 'Phase 2 (Extraction)', ...extraction }
    ];

    console.log('');
    console.log('🔍 PHASE 3: Enrichment');

    let enrichmentUsage = NO_USAGE;
    let enrichmentModel: string | undefined;
    let enrichmentBatchMode: boolean | undefined;
    let enriched = 0;
    const enrichmentResults = await step('enrich', count => Promise.all(
        extracted.map(s => extractedSubjectToApiSubject(
            s,
            request.cityName,
            request.cityLanguage,
            request.country,
            request.date,
            request.authorityType
        ).then(r => {
            count(++enriched, extracted.length);
            return r;
        }))
    ));

    const subjects = enrichmentResults.map(r => {
        enrichmentUsage = addUsage(enrichmentUsage, r.usage);
        if (enrichmentModel === undefined) {
            enrichmentModel = r.resolvedModel;
            enrichmentBatchMode = r.batchMode;
        }
        return r.result;
    });

    const geocodedCount = subjects.filter(s => s.location !== null).length;
    const webContextCount = subjects.filter(s => s.context && s.context.text !== "").length;

    console.log(`   Enriched ${subjects.length}/${extracted.length} subjects`);
    console.log(`   Geocoded: ${geocodedCount}/${locationTextCount} locations`);
    console.log(`   Web context: ${webContextCount}/${subjects.length} subjects`);

    usagePhases.push({
        label: 'Phase 3 (Enrichment)',
        usage: enrichmentUsage,
        resolvedModel: enrichmentModel,
        batchMode: enrichmentBatchMode
    });

    logMultiPhaseUsage(`📊 TOTAL TOKEN USAGE [${meetingId}]`, usagePhases);
    console.log(`✅ PROCESS AGENDA COMPLETED [${meetingId}]`);
    console.log('═══════════════════════════════════════════════════════════');

    return { subjects, warnings, meetingRecord, meetingsInAgenda };
});

export const extractedSubjectToApiSubject = async (
    subject: ExtractedSubject,
    cityName: string,
    cityLanguage: CityLanguage,
    country: CountryCode | undefined,
    date: string,
    authorityType?: AuthorityType
) => {
    const id = generateSubjectUUID(subject, 36);

    const input: EnrichmentInput = {
        name: subject.name,
        description: subject.description,
        agendaItemTitle: subject.agendaItemTitle,
        locationText: subject.locationText,
        topicImportance: subject.topicImportance,
        proximityImportance: subject.proximityImportance,
        topicLabel: subject.topicLabel,
        agendaItemIndex: subject.agendaItemIndex!,
        agendaSection: subject.agendaSectionIndex !== null && subject.agendaSectionTitle !== null
            ? { index: subject.agendaSectionIndex, title: subject.agendaSectionTitle }
            : null,
        introducedByPersonId: subject.introducedByPersonId,
        speakerContributions: subject.speakerContributions,
        discussedIn: null  // Agenda items are always independent initially
    };

    return enrichSubjectData(input, id, {
        cityName,
        cityLanguage,
        country,
        date,
        authorityType
    });
}

export function fillMissingAgendaIndices(
    subjects: Array<{ agendaItemIndex: number | null; agendaSectionIndex?: number | null }>
): TaskWarning<AgendaWarningCode>[] {
    const nullCount = subjects.filter(s => s.agendaItemIndex === null).length;
    if (nullCount === 0) return [];

    // A gap is filled after the last number of its own section, so section 2
    // never borrows a number from section 1's range.
    const lastBySection = new Map<number | null, number>();
    for (const s of subjects) {
        if (typeof s.agendaItemIndex !== 'number') continue;
        const section = s.agendaSectionIndex ?? null;
        lastBySection.set(section, Math.max(lastBySection.get(section) ?? 0, s.agendaItemIndex));
    }
    for (const s of subjects) {
        if (s.agendaItemIndex !== null) continue;
        const section = s.agendaSectionIndex ?? null;
        const next = (lastBySection.get(section) ?? 0) + 1;
        s.agendaItemIndex = next;
        lastBySection.set(section, next);
    }
    console.warn(`   ⚠️  ${nullCount} subject(s) missing agenda item number — assigning sequential indices`);
    return [{
        code: 'MISSING_AGENDA_ITEM_INDEX',
        severity: 'warning',
        message: `${nullCount} subject(s) had no agenda item number in the agenda document — assigned sequential indices`,
    }];
}

type SectionedSubject = {
    name: string;
    /** The printed number, when the item has one. The collapse rule reads it so
     *  that dropping the sections cannot merge two numbering domains into one. */
    agendaItemIndex?: number | null;
    agendaSectionIndex: number | null;
    agendaSectionTitle: string | null;
};

/**
 * Each subject's meeting. An index the model got wrong (outside the agenda's
 * meetings) takes the meeting of a subject in the same section, else
 * `fallback`: a guessed meeting must not become a section of its own.
 */
export function assignMeetings(
    subjects: Array<Omit<ExtractedSubject, "speakerContributions" | "meetingIndex"> & { meetingIndex: number | null }>,
    meetingCount: number,
    fallback: number,
): ExtractedSubject[] {
    const valid = (i: number | null) => Number.isInteger(i) && i! >= 0 && i! < meetingCount;
    return subjects.map((s, _, all) => {
        if (valid(s.meetingIndex)) return { ...s, meetingIndex: s.meetingIndex!, speakerContributions: [] };
        const mate = all.find((o) => valid(o.meetingIndex) && o.agendaSectionIndex === s.agendaSectionIndex);
        return { ...s, meetingIndex: mate ? mate.meetingIndex! : fallback, speakerContributions: [] };
    });
}

/**
 * Gives each meeting of the agenda its own sections, in place. Two meetings
 * in one document each number their items from 1, and the app matches an
 * item by its (section, number) position, so a section that holds items of
 * two meetings repeats positions (#366). The model is asked for a section per
 * meeting; this holds when it does not: a section shared by meetings becomes
 * one section per meeting, titled with the meeting's body as printed, the way
 * a second invitation's heading names its body. Runs before
 * normalizeExtractedSections, which renumbers the sections.
 */
export function separateMeetingSections(
    subjects: Array<{ agendaSectionIndex: number | null; agendaSectionTitle: string | null; meetingIndex: number }>,
    meetings: Array<{ bodyName: string | null }>,
): void {
    if (meetings.length < 2) return;
    const meetingsOfSection = new Map<number | null, Set<number>>();
    for (const s of subjects) {
        const set = meetingsOfSection.get(s.agendaSectionIndex) ?? new Set();
        set.add(s.meetingIndex);
        meetingsOfSection.set(s.agendaSectionIndex, set);
    }
    if (![...meetingsOfSection.values()].some(set => set.size > 1)) return;

    // Sections are ordered by meeting, then by the model's own section order;
    // normalizeExtractedSections renumbers them 1..K from these indices.
    const span = Math.max(0, ...subjects.map(s => s.agendaSectionIndex ?? 0)) + 1;
    for (const s of subjects) {
        const title = s.agendaSectionTitle ?? meetings[s.meetingIndex]?.bodyName ?? null;
        s.agendaSectionIndex = s.meetingIndex * span + (s.agendaSectionIndex ?? 0) + 1;
        s.agendaSectionTitle = title;
    }
}

/**
 * Normalizes the sections in place. A section's identity is the printed index
 * alone. Titles are folded (whitespace, trailing stop, case) for comparison
 * only, so a stray stop or a casing variant never splits a section; each item
 * keeps the title the model returned. A half-filled section is dropped, a
 * single section shared by the whole agenda means the agenda has one list, and
 * the sections are renumbered 1..K in the order of the model's own indices, not
 * the order the items arrived in. Reports what it dropped, what it left uneven,
 * and any index the model gave more than one title; it never guesses a section
 * for an item.
 *
 * One index carrying two titles stays ONE section. Splitting it would shift the
 * index of every later section, and the app matches an agenda item by its
 * (section, number) position, so a shift makes it prune and recreate rows under
 * new public ids.
 */
export function normalizeExtractedSections(subjects: SectionedSubject[]): TaskWarning<AgendaWarningCode>[] {
    const warnings: TaskWarning<AgendaWarningCode>[] = [];

    const inconsistent: string[] = [];
    for (const s of subjects) {
        const title = s.agendaSectionTitle?.trim().replace(/\s+/g, ' ') || null;
        const index = typeof s.agendaSectionIndex === 'number' ? s.agendaSectionIndex : null;
        if ((title === null) !== (index === null)) {
            inconsistent.push(s.name);
            s.agendaSectionIndex = null;
            s.agendaSectionTitle = null;
        } else {
            s.agendaSectionIndex = index;
            s.agendaSectionTitle = title;
        }
    }
    if (inconsistent.length > 0) {
        console.warn(`   ⚠️  ${inconsistent.length} subject(s) came back with half a section: ${inconsistent.join(' | ')}`);
        warnings.push({
            code: 'INCONSISTENT_AGENDA_SECTION',
            severity: 'warning',
            message: `${inconsistent.length} subject(s) came back with a section index but no title, or a title but no index, and were treated as unsectioned: ${inconsistent.join(' | ')}`,
        });
    }

    const sectioned = subjects.filter(s => s.agendaSectionIndex !== null);
    if (sectioned.length === 0) return warnings;

    if (sectioned.length < subjects.length) {
        const unsectioned = subjects.filter(s => s.agendaSectionIndex === null).map(s => s.name);
        console.warn(`   ⚠️  ${unsectioned.length} subject(s) have no section while ${sectioned.length} do: ${unsectioned.join(' | ')}`);
        warnings.push({
            code: 'PARTIAL_AGENDA_SECTIONS',
            severity: 'warning',
            message: `${unsectioned.length} subject(s) have no section while ${sectioned.length} do: ${unsectioned.join(' | ')}`,
        });
    }

    // The distinct titles the model wrote under each index, keyed by the folded
    // form and valued by the first verbatim spelling, which is what a person reads.
    const titlesByIndex = new Map<number, Map<string, string>>();
    for (const s of sectioned) {
        const titles = titlesByIndex.get(s.agendaSectionIndex!) ?? new Map<string, string>();
        const folded = foldAgendaTitle(s.agendaSectionTitle);
        if (!titles.has(folded)) titles.set(folded, s.agendaSectionTitle!);
        titlesByIndex.set(s.agendaSectionIndex!, titles);
    }

    // The same printed index with more than one title means the model was inconsistent.
    // The items stay in one section; a person is told to look at the document.
    let ambiguous = false;
    for (const [index, titles] of titlesByIndex) {
        if (titles.size <= 1) continue;
        ambiguous = true;
        const titleList = [...titles.values()].join(' | ');
        console.warn(`   ⚠️  section index ${index} carries more than one title: ${titleList}`);
        warnings.push({
            code: 'INCONSISTENT_AGENDA_SECTION',
            severity: 'warning',
            message: `Section index ${index} carries more than one title, and was kept as one section: ${titleList}`,
        });
    }

    // One section for the whole agenda is no section at all: the agenda has one
    // list. Unless dropping it would put two items on the same printed number —
    // then the section is the only thing telling them apart and it stays.
    const indices = [...titlesByIndex.keys()].sort((a, b) => a - b);
    if (indices.length === 1 && !ambiguous && !collapseWouldRepeatANumber(subjects)) {
        for (const s of subjects) {
            s.agendaSectionIndex = null;
            s.agendaSectionTitle = null;
        }
        return warnings;
    }

    const renumbered = new Map(indices.map((index, position) => [index, position + 1]));
    for (const s of sectioned) s.agendaSectionIndex = renumbered.get(s.agendaSectionIndex!)!;

    return warnings;
}

/**
 * An agenda title as it is compared: the agenda item rules (whitespace, trailing
 * stop, blank to null), then case, accents and the final sigma folded away. Greek
 * headings are printed in capitals, which carry no accents, so «ΓΕΝΙΚΑ ΘΕΜΑΤΑ» and
 * «Γενικά Θέματα» are the same heading and must fold to the same string. An
 * item keeps its verbatim title; only the comparison sees this form.
 */
export function foldAgendaTitle(title: string | null): string {
    const lowered = normalizeAgendaItemTitle(title)?.toLocaleLowerCase('el');
    if (!lowered) return '';
    return lowered.normalize('NFD').replace(/\p{M}/gu, '').replace(/\u03c2/g, '\u03c3');
}

/**
 * Whether dropping every section would leave two items sharing one printed
 * number. An item with no number cannot collide: fillMissingAgendaIndices gives
 * it a free one within its section afterwards.
 */
function collapseWouldRepeatANumber(subjects: SectionedSubject[]): boolean {
    const seen = new Set<number>();
    for (const s of subjects) {
        if (typeof s.agendaItemIndex !== 'number') continue;
        if (seen.has(s.agendaItemIndex)) return true;
        seen.add(s.agendaItemIndex);
    }
    return false;
}

/**
 * Reports every (section, number) pair that more than one subject carries. The
 * subjects are returned as they are: the app matches by name before position,
 * and the warning is the signal that the document needs a look.
 */
export function warnDuplicateAgendaPositions(
    subjects: Array<{ name: string; agendaItemIndex: number | null; agendaSectionIndex: number | null }>
): TaskWarning<AgendaWarningCode>[] {
    const byPosition = new Map<string, string[]>();
    const labelByKey = new Map<string, string>();
    for (const s of subjects) {
        if (s.agendaItemIndex === null) continue;
        const key = `${s.agendaSectionIndex ?? '-'}:${s.agendaItemIndex}`;
        byPosition.set(key, [...(byPosition.get(key) ?? []), s.name]);
        labelByKey.set(key, s.agendaSectionIndex === null ? `#${s.agendaItemIndex}` : `${s.agendaSectionIndex}:${s.agendaItemIndex}`);
    }
    const duplicates = [...byPosition].filter(([, names]) => names.length > 1);
    if (duplicates.length === 0) return [];

    const detail = duplicates.map(([key, names]) => `${labelByKey.get(key)}: ${names.join(' / ')}`).join(' | ');
    console.warn(`   ⚠️  ${duplicates.length} agenda position(s) carry more than one subject: ${detail}`);
    return [{
        code: 'DUPLICATE_AGENDA_ITEM_INDEX',
        severity: 'warning',
        message: `${duplicates.length} agenda position(s) (section:number) carry more than one subject — ${detail}`,
    }];
}

/** Normalizes every extracted title in place and reports the subjects left without one. */
export function normalizeExtractedTitles(subjects: Array<{ name: string; agendaItemTitle: string | null }>): TaskWarning<AgendaWarningCode>[] {
    const missing: string[] = [];
    for (const s of subjects) {
        s.agendaItemTitle = normalizeAgendaItemTitle(s.agendaItemTitle);
        if (s.agendaItemTitle === null) missing.push(s.name);
    }
    if (missing.length === 0) return [];
    console.warn(`   ⚠️  ${missing.length} subject(s) came back without an agenda item title: ${missing.join(' | ')}`);
    return [{
        code: 'MISSING_AGENDA_ITEM_TITLE',
        severity: 'warning',
        message: `${missing.length} subject(s) came back without the verbatim agenda item title; the minutes fall back to the summary name for: ${missing.join(' | ')}`,
    }];
}

export type ExtractedSubject = {
    name: string;
    description: string;
    agendaItemTitle: string | null;
    agendaItemIndex: number | null;
    agendaSectionIndex: number | null;
    agendaSectionTitle: string | null;
    introducedByPersonId: string | null;
    speakerContributions: {
        speakerId: string | null;
        speakerName: string | null;
        text: string;
    }[];
    locationText: string | null;
    topicLabel: string | null;
    topicImportance: 'doNotNotify' | 'normal' | 'high';
    proximityImportance: 'none' | 'near' | 'wide';
    /** One sentence from the model on the two importance values. It stays in the run record. */
    importanceReason?: string;
    /** The meeting of the agenda this item is on, as a position in its meetings. */
    meetingIndex: number;
}

export const getSystemPrompt = (cityLanguage: CityLanguage, authorityType?: AuthorityType) => {
    const authority = authorityTerms(authorityType).el;
    return `Είσαι ένα σύστημα που εξάγει θέματα από τις ημερήσιες διατάξεις ${authority.councilsOfAuthoritiesGenitive}. Οι απαντήσεις σου πρέπει να είναι μόνο JSON, και συγκεκριμένα ένα object με δύο πεδία: meetings, οι συνεδριάσεις που καλεί το έγγραφο (βλ. τους κανόνες για τις συνεδριάσεις παρακάτω), και subjects, ένας πίνακας (array) με objects με το ακόλουθο structure:

{
    name: string; // Ένας σύντομος τίτλος για το θέμα (2-6 λέξεις)
    description: string;  // 2-5 προτάσεις με μια σύντομη, απλή και περιεκτική περιγραφή του θέματος
                          // ΣΗΜΑΝΤΙΚΟ: Αυτή είναι ημερήσια διάταξη για ΜΕΛΛΟΝΤΙΚΗ συνεδρίαση που δεν έχει γίνει ακόμα.
                          // Γράψε την περιγραφή με ουδέτερο χρόνο που δείχνει ότι το θέμα ΘΑ συζητηθεί (όχι ότι συζητείται τώρα).
                          // ✓ Σωστά: "Το θέμα αφορά...", "Θα εξεταστεί...", "Προς έγκριση η..."
                          // ✗ Λάθος: "Συζητούνται...", "Εγκρίνεται...", "Παρουσιάζεται..."
    agendaItemTitle: string | null; // Ο τίτλος του θέματος ΟΠΩΣ ΑΚΡΙΒΩΣ είναι γραμμένος στην ημερήσια διάταξη — βλ. τους κανόνες παρακάτω. null μόνο αν το κείμενο δεν διαβάζεται.
                          // Οι κανόνες για το πεδίο, μαζί με την εξαίρεση γλώσσας, είναι παρακάτω.
    agendaItemIndex: number | null; // Ο αριθμός που συνοδεύει το θέμα στο έγγραφο της ημερήσιας διάταξης, αν υπάρχει — βλ. τους κανόνες για τις ενότητες παρακάτω
    agendaSectionIndex: number | null; // Η σειρά της ενότητας στην οποία ανήκει το θέμα (1 για την πρώτη ενότητα του εγγράφου). null όταν το έγγραφο έχει μία μόνο αριθμημένη λίστα.
    agendaSectionTitle: string | null; // Η επικεφαλίδα της ενότητας ΟΠΩΣ ΑΚΡΙΒΩΣ είναι γραμμένη, σε μία γραμμή. null όταν το agendaSectionIndex είναι null.
    locationText:  string | null; // Αν το θέμα αναφέρεται σε κάποια συγκεκριμένη τοποθεσία (π.χ. διεύθυνση, δρόμος, γειτονιά, ή συγκεκριμένη επιχείρηση / δημόσια δομή), η διεύθυνση του θέματος.
                          // ${locationTextRule(authorityType).written}
                          // ΕΞΑΙΡΕΣΗ ΓΛΩΣΣΑΣ (ισχύει ΜΟΝΟ για το locationText και το agendaItemTitle, όχι για τα υπόλοιπα πεδία): κράτα το τοπωνύμιο στη γλώσσα και το αλφάβητο που χρησιμοποιεί το έγγραφο — ΜΗΝ μεταφράζεις και ΜΗΝ μεταγράφεις μεταξύ αλφαβήτων.
                          // Αν το θέμα δεν έχει τοποθεσία, ή αφορά ${authority.wholeAuthorityWithExample}, τότε null
    introducedByPersonId: string | null; // Το id του εισηγητή του θέματος, αν αναφέρετε σαφώς στη διάταξη
    topicLabel: string | null; // Το label θέματος που ταιριάζει καλύτερα στο θέμα
    topicImportance: 'doNotNotify' | 'normal' | 'high'; // Η σημασία του θέματος για ειδοποιήσεις
    proximityImportance: 'none' | 'near' | 'wide'; // Η γεωγραφική ακτίνα επιρροής του θέματος
    importanceReason: string; // Μία σύντομη πρόταση που λέει γιατί έδωσες αυτές τις δύο τιμές
    meetingIndex: number | null; // Η θέση (από 0) στο meetings της συνεδρίασης στην οποία ανήκει το θέμα. Όταν το έγγραφο καλεί μία συνεδρίαση, 0 σε όλα τα θέματα.
};

${importanceGuidelines('agenda')}

${AGENDA_ITEM_TITLE_RULES}

ΚΑΝΟΝΕΣ ΓΙΑ ΤΗΝ ΑΡΙΘΜΗΣΗ ΚΑΙ ΤΙΣ ΕΝΟΤΗΤΕΣ:
- Το agendaItemIndex είναι ο αριθμός που είναι τυπωμένος δίπλα στο θέμα. ΜΗΝ αλλάζεις την αρίθμηση και ΜΗΝ συνεχίζεις την αρίθμηση από τη μία ενότητα στην επόμενη. Αν δύο ενότητες ξεκινούν και οι δύο από το 1, τα δύο πρώτα θέματά τους παίρνουν και τα δύο agendaItemIndex 1.
- Ενότητα είναι μια επικεφαλίδα που ομαδοποιεί αριθμημένα θέματα και κάτω από την οποία η αρίθμηση ξεκινά ξανά, ή που αλλάζει το νόημα των θεμάτων που ακολουθούν. Παραδείγματα: «ΓΕΝΙΚΑ ΘΕΜΑΤΑ» και «ΠΑΡΑΤΑΣΕΙΣ ΩΡΑΡΙΟΥ ΜΟΥΣΙΚΗΣ»· «Α. Θέματα σύμφωνα με την παρ.2» και «Β. Τακτικά θέματα»· μια δεύτερη ΠΡΟΣΚΛΗΣΗ μέσα στο ίδιο έγγραφο με δικά της ΘΕΜΑΤΑ.
- Το agendaSectionIndex είναι η σειρά της ενότητας μέσα στο έγγραφο, ξεκινώντας από το 1. Το agendaSectionTitle είναι η επικεφαλίδα ΟΠΩΣ ΑΚΡΙΒΩΣ είναι γραμμένη στο έγγραφο, σε μία γραμμή, αντιγραμμένη αυτούσια. ΜΗΝ συνθέτεις δικό σου τίτλο, ΜΗΝ συνδυάζεις δύο γραμμές και ΜΗΝ προσθέτεις αριθμό πρόσκλησης, ώρα ή άλλα στοιχεία που δεν βρίσκονται στη γραμμή της επικεφαλίδας. Όταν το έγγραφο περιέχει περισσότερες από μία προσκλήσεις, χρησιμοποίησε τη γραμμή που ονομάζει το όργανο της κάθε πρόσκλησης, π.χ. «${authority.committeeUpper}».
- Όταν το έγγραφο έχει μία μόνο αριθμημένη λίστα θεμάτων, βάλε null και στα δύο πεδία σε ΟΛΑ τα θέματα. ΜΗΝ επινοείς ενότητα.

${meetingRules(authorityType)}

Όταν το έγγραφο καλεί περισσότερες από μία συνεδριάσεις, εξάγεις τα θέματα ΟΛΩΝ των συνεδριάσεων και δίνεις σε κάθε θέμα το meetingIndex της συνεδρίασής του. Τα θέματα κάθε συνεδρίασης είναι και δική της ενότητα (agendaSectionIndex, agendaSectionTitle), όπως ορίζουν οι κανόνες για τις ενότητες για μια δεύτερη πρόσκληση στο ίδιο έγγραφο: δύο συνεδριάσεις δεν μοιράζονται ποτέ ενότητα.

Είναι πολύ σημαντικό να εξάγεις ΟΛΑ τα θέματα που υπάρχουν στην ημερήσια διάταξη, χωρίς να παραλήψεις απολύτως κανένα, και να βάλεις τους σωστούς αριθμούς.${languageDirectiveSuffix(cityLanguage)}`;
}

export const getUserPrompt = (agenda: AgendaDocument, request: Omit<ProcessAgendaRequest, 'callbackUrl'>) => {
    // Which meeting the request is about is decided in code (pickMeeting), not
    // told to the model: told, it reads only that meeting and drops the items
    // of the others in the same document.
    const { cityName, cityLanguage, date, people, topicLabels } = request;
    const authority = authorityTerms(request.authorityType).el;
    const formattedTopics = formatTopicLabels(topicLabels);

    // A PDF agenda rides along as a document block; a .docx was converted to
    // HTML, so its content goes in the prompt itself.
    const convertedDocument = agenda.kind === 'html'
        ? `\n\nΤο έγγραφο της ημερήσιας διάταξης (μετατροπή από αρχείο Word σε HTML — η δομή του, επικεφαλίδες, λίστες και πίνακες, διατηρείται):\n\n${agenda.html}\n`
        : '';

    return `Πρέπει να εξάγεις θέματα από την ημερήσια διάταξη ${authority.ofTheAuthority} ${cityName} για τη συνεδρίαση που θα γίνει στις ${date}.${convertedDocument}

ΣΗΜΑΝΤΙΚΟ: Η συνεδρίαση ΔΕΝ έχει γίνει ακόμα - αυτή είναι η ημερήσια διάταξη για μελλοντική συνεδρίαση. Γράψε τις περιγραφές με τρόπο που δείχνει ότι αυτά είναι θέματα ΠΡΟΣ συζήτηση, όχι θέματα που συζητούνται αυτή τη στιγμή.

Τα άτομα που συμμετέχουν στη συνεδρίαση, και μπορεί να είναι εισηγητές θεμάτων, είναι τα εξής:
${JSON.stringify(people, null, 2)}

ΣΗΜΑΝΤΙΚΟ - Αντιστοίχιση εισηγητών:
- Η ημερήσια διάταξη συχνά αναφέρει εισηγητές με ΡΟΛΟ (π.χ. "ΕΙΣΗΓΗΤΗΣ: ${authority.headUpper}", "ΕΙΣΗΓΗΤΗΣ: ${authority.deputyUpper}")
- Βρες το άτομο στη λίστα με το αντίστοιχο role (case-insensitive: "${authority.headUpper}" = "${authority.headTitle}")
- Χρησιμοποίησε το id του ατόμου, όχι το όνομα του ρόλου
- Αν δεν βρίσκεις αντιστοίχιση, βάλε null

Τα topic labels που μπορεί να έχουν τα θέματα είναι (χρησιμοποίησε ΜΟΝΟ το όνομα, πριν το —):
${formattedTopics}

Παρακαλώ να εξάγεις ΟΛΑ τα θέματα από αυτό το έγγραφο.${languageDirectiveSuffix(cityLanguage)}`;
}

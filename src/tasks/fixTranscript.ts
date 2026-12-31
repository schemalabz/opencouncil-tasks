import { AuthorityType, CityLanguage, FixTranscriptResult } from "../types.js";
import { FixTranscriptRequest } from "../types.js";
import { defineTask, type Count } from "./defineTask.js";
import { addUsage, aiChat, NO_USAGE, ResultWithUsage } from "../lib/ai.js";
import { authorityTerms, DEFAULT_AUTHORITY_TYPE } from "../lib/authority.js";
import { getLanguageConfig } from "../lib/language.js";
import { identifyTranscriptSpeakers } from "./utils/speakerHints.js";

const MAX_PARALLEL_API_CALLS = 20;
// Attempts per segment: the numbered-line structure is validated
// programmatically, and a count mismatch gets a fresh retry
const MAX_FIX_ATTEMPTS = 3;

/** What the system prompt calls the meeting. "city council" is the text that every municipality has had. */
const MEETING_NAME: Record<AuthorityType, string> = { municipality: 'city council', region: 'regional council' };

export function buildSystemPrompt(language: CityLanguage, authorityType: AuthorityType = DEFAULT_AUTHORITY_TYPE): string {
    const config = getLanguageConfig(language);
    return `You are correcting an automatic transcription (made by ElevenLabs Scribe) of a ${config.promptName} ${MEETING_NAME[authorityType]} meeting. You receive ONE speaker segment: consecutive utterances spoken by the same person, as numbered lines:

1. <utterance>
2. <utterance>
...

OUTPUT: the same numbered lines, same count, each line corrected. No explanations. Never merge, split, reorder, or renumber lines — utterance boundaries carry timestamps and must not move, even if a sentence spans two lines.

${config.fixTranscriptNotes}`;
}

/** The names the correction is checked against, as the prompt lists them: one line per party. */
export type PartyNames = { name: string; people: { name: string }[] }[];

const NO_PARTY = "No party";

/**
 * The meeting's people by party, in the order the parties first appear. People
 * with no party (the general secretary, staff) come last, on a line of their own.
 */
export function groupPeopleByParty(people: NonNullable<FixTranscriptRequest['people']>): PartyNames {
    const byParty = new Map<string, { name: string }[]>();
    for (const person of people.filter(p => p.party)) {
        byParty.set(person.party!, [...(byParty.get(person.party!) ?? []), { name: person.name }]);
    }
    const withoutParty = people.filter(p => !p.party).map(p => ({ name: p.name }));
    return [
        ...[...byParty].map(([name, members]) => ({ name, people: members })),
        ...(withoutParty.length > 0 ? [{ name: NO_PARTY, people: withoutParty }] : []),
    ];
}

/**
 * The prompt names the city, the roster and the agenda, never the speaker.
 * The speaker tag's person is the voiceprint's guess on a first run and an
 * earlier hint's on a re-run, and a corrector told that name would resolve a
 * garbled self-introduction toward it; the identification that reads the
 * corrected text would then confirm the guess it was meant to check.
 */
export function buildUserPrompt(
    cityName: string,
    parties: PartyNames,
    agenda: { name: string }[],
    utterances: string[],
    authorityType?: AuthorityType
): string {
    const agendaBlock = agenda.length > 0
        ? `Agenda items of this meeting (source for street/project/entity names):\n${agenda.map((s, i) => `${i + 1}. ${s.name}`).join('\n')}\n`
        : '';
    return `${authorityTerms(authorityType).en.label}: ${cityName}
Roster (party — members):
${parties.map(p => `${p.name}: ${p.people.map(x => x.name).join(', ')}`).join('\n')}
${agendaBlock}Correct the numbered utterances:
${utterances.map((u, i) => `${i + 1}. ${u}`).join('\n')}`;
}

function countNumberedLines(text: string): number {
    return text.split('\n').filter((line) => /^\s*\d+\.\s/.test(line)).length;
}

/**
 * Parses the model's numbered-line output back into utterances.
 *
 * Lines must be numbered sequentially from 1; non-empty lines that don't start
 * the next expected number are treated as wrapped continuations of the previous
 * utterance. Returns null when the structure or count doesn't match, so the
 * caller can retry instead of corrupting utterance/timestamp alignment.
 */
export function parseNumberedUtterances(text: string, expectedCount: number): string[] | null {
    const parsed: string[] = [];

    for (const line of text.trim().split('\n')) {
        const match = line.match(/^\s*(\d+)\.\s+(.*)$/);
        if (match && parseInt(match[1], 10) === parsed.length + 1) {
            parsed.push(match[2].trim());
        } else if (match) {
            // A numbered line with the wrong index means skipped, duplicated,
            // or reordered numbering. Folding it into the previous utterance
            // would corrupt the record silently — reject so the caller retries.
            return null;
        } else if (line.trim() === '') {
            continue;
        } else if (parsed.length > 0) {
            parsed[parsed.length - 1] += ' ' + line.trim();
        } else {
            return null; // preamble before the first numbered line
        }
    }

    return parsed.length === expectedCount ? parsed : null;
}

/** The transcript as it reads once the corrections are applied. Utterances the corrections leave out keep their text. */
export function applyCorrections(
    transcript: FixTranscriptRequest['transcript'],
    corrections: FixTranscriptResult['updateUtterances']
): FixTranscriptRequest['transcript'] {
    const correctedText = new Map(corrections.map(c => [c.utteranceId, c.text]));
    return transcript.map(segment => {
        const utterances = segment.utterances.map(u => correctedText.has(u.utteranceId) ? { ...u, text: correctedText.get(u.utteranceId)! } : u);
        return { ...segment, utterances, text: utterances.map(u => u.text).join(' ') };
    });
}

/** The text corrections alone, one call per speaker segment: the first half of fixTranscript. */
export async function correctTranscript(
    request: FixTranscriptRequest,
    count: Count
): Promise<ResultWithUsage<FixTranscriptResult['updateUtterances']>> {
    // A caller that predates `people` still sends them grouped by party.
    const partiesWithPeople = request.people ? groupPeopleByParty(request.people) : request.partiesWithPeople ?? [];
    return fixSpeakerSegments(request.transcript, request.cityName, request.cityLanguage, request.authorityType, partiesWithPeople, request.agendaItems ?? [], count);
}

export const fixTranscript = defineTask({
    correct: { label: 'Correct transcript', unit: 'segments' },
    speakers: { label: 'Identify speakers' },
}, async (request: FixTranscriptRequest, step): Promise<FixTranscriptResult & { usage: typeof NO_USAGE }> => {
    const { transcript, cityName, cityLanguage } = request;
    console.log(`Fixing transcript for ${cityName} (${cityLanguage}) with ${transcript.length} segments`);
    const inputUtterances = transcript.flatMap(s => s.utterances.map(u => u.text)).length;

    // The corrections come first: the identification reads the text they
    // produce. Raw transcription mangles names, and names are what the
    // identification goes by. The corrected text is also what readers and
    // reviewers see, so the quotes in the hints match the transcript.
    const allResults = await step('correct', count => correctTranscript(request, count));
    const identified = await step('speakers', () => identifyTranscriptSpeakers({ ...request, transcript: applyCorrections(transcript, allResults.result) }));
    const usage = addUsage(allResults.usage, identified.usage);
    const markedUncertain = allResults.result.filter(r => r.markUncertain).length;
    console.log(`Proposing ${allResults.result.length} updates (${allResults.result.length / inputUtterances * 100}%), ${markedUncertain} marked uncertain`);
    console.log(identified.result
        ? `Identified ${identified.result.speakerHints.length} roster speakers and ${identified.result.unlistedSpeakerHints.length} unlisted speakers from the transcript`
        : "No speaker identification: the request has no people or speaker tag ids, or the pass failed");
    console.log(`Total usage: ${usage.input_tokens} input tokens, ${usage.output_tokens} output tokens`);

    return {
        updateUtterances: allResults.result,
        speakerHints: identified.result?.speakerHints,
        unlistedSpeakerHints: identified.result?.unlistedSpeakerHints,
        usage,
    };
});

async function processSpeakerSegment(
    segment: FixTranscriptRequest['transcript'][0],
    cityName: string,
    cityLanguage: CityLanguage,
    authorityType: AuthorityType | undefined,
    partiesWithPeople: PartyNames,
    agendaItems: { name: string }[]
): Promise<ResultWithUsage<FixTranscriptResult['updateUtterances']>> {
    if (segment.utterances.length === 0) {
        console.warn(`Speaker segment has no utterances: skipping`);
        return { result: [], usage: NO_USAGE };
    }

    const utteranceTexts = segment.utterances.map(u => u.text);
    const userPrompt = buildUserPrompt(cityName, partiesWithPeople, agendaItems, utteranceTexts, authorityType);
    const systemPrompt = buildSystemPrompt(cityLanguage, authorityType);

    let usage = NO_USAGE;
    let structureReminder = "";
    for (let attempt = 1; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
        const result = await aiChat<string>({
            model: "claude-sonnet-4-6",
            label: "transcript-fix",
            systemPrompt,
            userPrompt: userPrompt + structureReminder,
            parseJson: false
        });
        usage = addUsage(usage, result.usage);

        const fixedUtterances = parseNumberedUtterances(result.result, segment.utterances.length);
        if (!fixedUtterances) {
            // aiChat pins temperature 0, so an identical retry prompt would get
            // an identical response — tell the model what was wrong instead
            const observedLines = countNumberedLines(result.result);
            const problem = observedLines === segment.utterances.length
                ? "its numbered lines were malformed (they must start at 1., increase sequentially, and have no text before the first numbered line)"
                : `it contained ${observedLines} numbered lines but the input has ${segment.utterances.length} utterances`;
            structureReminder = `\n\nIMPORTANT (retry ${attempt + 1}): your previous response could not be used because ${problem}. Output ONLY lines numbered 1. to ${segment.utterances.length}, exactly one line per input utterance, with no preamble or explanations.`;
            console.error(`Output structure mismatch for ${segment.speakerName} (attempt ${attempt}/${MAX_FIX_ATTEMPTS}): expected ${segment.utterances.length} numbered utterances, got ${observedLines}`);
            continue;
        }

        const utteranceUpdates = fixedUtterances.map((u, index) => {
            const utterance = segment.utterances[index];
            if (utterance.text.trim() === u) {
                return null; // no change, omit
            }

            return {
                utteranceId: utterance.utteranceId,
                text: u,
                markUncertain: false
            };
        }).filter(u => u !== null);

        console.log(`Fixed ${utteranceUpdates.length} (${utteranceUpdates.length / segment.utterances.length * 100}%) utterances for ${segment.speakerName}`);

        return { result: utteranceUpdates, usage };
    }

    console.error(`Giving up on segment for ${segment.speakerName} after ${MAX_FIX_ATTEMPTS} attempts`);
    return { result: [], usage };
}

async function fixSpeakerSegments(
    speakerSegments: FixTranscriptRequest['transcript'],
    cityName: string,
    cityLanguage: CityLanguage,
    authorityType: AuthorityType | undefined,
    partiesWithPeople: PartyNames,
    agendaItems: { name: string }[],
    count: Count
): Promise<ResultWithUsage<FixTranscriptResult['updateUtterances']>> {
    const allResults: FixTranscriptResult['updateUtterances'] = [];
    let processedCount = 0;

    let usage = NO_USAGE;
    count(0, speakerSegments.length);

    // Process segments in batches
    for (let i = 0; i < speakerSegments.length; i += MAX_PARALLEL_API_CALLS) {
        const batch = speakerSegments.slice(i, i + MAX_PARALLEL_API_CALLS);
        const batchPromises = batch.map(segment =>
            processSpeakerSegment(segment, cityName, cityLanguage, authorityType, partiesWithPeople, agendaItems)
        );

        const batchResults = await Promise.all(batchPromises);
        processedCount += batch.length;
        console.log(`Processed ${processedCount} of ${speakerSegments.length} speaker segments (${processedCount / speakerSegments.length * 100}%)`);
        count(processedCount, speakerSegments.length);

        for (const results of batchResults) {
            allResults.push(...results.result);
            usage = addUsage(usage, results.usage);
        }
    }

    return { result: allResults, usage };
}

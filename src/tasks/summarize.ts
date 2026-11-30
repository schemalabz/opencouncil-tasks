import { ResultWithUsage, addUsage, NO_USAGE } from "../lib/ai.js";
import {
    CityLanguage,
    CountryCode,
    SummarizeRequest,
    SummarizeResult,
    Subject,
    DiscussionStatus
} from "../types.js";
import { Task } from "./pipeline.js";
import dotenv from 'dotenv';
import { IdCompressor, extractMeetingId } from "../utils.js";
import { enrichSubjectData, type EnrichmentInput } from "../lib/subjectEnrichment.js";
import { throwIfCancelled } from "../lib/taskControl.js";
import { compressIds, decompressIds } from "./summarize/compression.js";
import { logUsage, logMultiPhaseUsage } from "../lib/usageLogging.js";
import { withPhaseSpan } from "../lib/observability.js";
import { processBatchesWithState } from "./summarize/batchProcessing.js";
import { generateSpeakerContributions } from "./summarize/speakerContributions.js";
import { applyWrittenSubjects, writeSubjectDescriptions } from "./summarize/subjectDescriptions.js";
import { mergeSubjects } from "./summarize/mergeSubjects.js";
import { SubjectInProgress } from "./summarize/types.js";
import { withoutNewOutOfAgendaSubjects } from "./summarize/utils.js";
dotenv.config();

export const summarize: Task<SummarizeRequest, SummarizeResult> = async (request, onProgress) => {
    const meetingId = extractMeetingId(request.callbackUrl);

    console.log('═══════════════════════════════════════════════════════════');
    console.log(`🚀 SUMMARIZE TASK STARTED [${meetingId}]`);
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`📊 Request Details:`);
    console.log(`   • Meeting: ${meetingId}`);
    console.log(`   • Transcript segments: ${request.transcript.length}`);
    console.log(`   • Total utterances: ${request.transcript.reduce((sum, seg) => sum + seg.utterances.length, 0)}`);
    console.log(`   • Requested subjects: ${request.requestedSubjects.length}`);
    console.log(`   • Existing subjects: ${request.existingSubjects.length}`);
    console.log(`   • City: ${request.cityName}`);
    console.log(`   • Date: ${request.date}`);
    console.log(`   • Topic labels: ${request.topicLabels.map(t => t.name).join(', ')}`);
    if (request.additionalInstructions) {
        console.log(`   • Additional instructions: ${request.additionalInstructions.substring(0, 100)}...`);
    }
    console.log('───────────────────────────────────────────────────────────');

    const idCompressor = new IdCompressor();
    const compressedRequest = compressIds(request, idCompressor);
    console.log(`🔧 ID compression: ${idCompressor.size()} IDs compressed`);

    // Phase 1: Unified batch processing (replaces two-pass system)
    console.log('');
    console.log('📝 PHASE 1: Batch Processing');
    onProgress("batch_processing", 0);
    let { speakerSegmentSummaries, subjects, allUtteranceStatuses, usage: phase1Usage, resolvedModel: phase1Model, batchMode: phase1Batch } =
        await withPhaseSpan('Phase 1: Batch Processing', () =>
            processBatchesWithState(compressedRequest, idCompressor, onProgress));

    console.log(`✅ Batch processing complete:`);
    console.log(`   • Speaker segment summaries: ${speakerSegmentSummaries.length}`);
    console.log(`   • Subjects extracted: ${subjects.length}`);
    console.log(`   • Utterance statuses: ${allUtteranceStatuses.length}`);
    logUsage('Phase 1 tokens', phase1Usage);

    // The office entered the out-of-agenda items: none is added, whatever the model returned.
    if (request.outOfAgendaComplete) {
        const kept = withoutNewOutOfAgendaSubjects(subjects, allUtteranceStatuses, new Set(compressedRequest.existingSubjects.map(s => s.id)));
        if (kept.dropped.length > 0) console.log(`   • Dropped ${kept.dropped.length} new out-of-agenda subject(s): the list is complete`);
        subjects = kept.subjects;
        allUtteranceStatuses = kept.statuses;
    }

    // Phase 1.5: Merge duplicate/fragmented subjects across batches
    console.log('');
    console.log('🔀 PHASE 1.5: Subject Merge');
    onProgress("subject_merge", 0);
    const mergeResult = await withPhaseSpan('Phase 1.5: Subject Merge', () =>
        mergeSubjects(subjects, allUtteranceStatuses));
    subjects = mergeResult.subjects;
    allUtteranceStatuses = mergeResult.allUtteranceStatuses;
    const phase1_5Usage = mergeResult.usage;
    const phase1_5Model = mergeResult.resolvedModel;
    const phase1_5Batch = mergeResult.batchMode;
    if (mergeResult.mergeCount > 0) {
        console.log(`   Subjects after merge: ${subjects.length}`);
    }
    logUsage('Phase 1.5 tokens', phase1_5Usage);
    onProgress("subject_merge", 1);

    // Phase 2: Generate speaker contributions from discussion ranges
    console.log('');
    console.log('💬 PHASE 2: Speaker Contributions');
    onProgress("speaker_contributions", 0);
    let phase2Usage = NO_USAGE;
    let phase2Model: string | undefined;
    let phase2Batch: boolean | undefined;

    // Count and skip secondary subjects
    const secondarySubjects = subjects.filter(s => s.discussedIn !== null);
    const primarySubjects = subjects.filter(s => s.discussedIn === null);

    if (secondarySubjects.length > 0) {
        console.log(`   ℹ️  Skipping ${secondarySubjects.length} secondary subjects (discussed jointly):`);
        secondarySubjects.forEach(s => {
            const primary = subjects.find(p => p.id === s.discussedIn);
            console.log(`      • "${s.name}" → discussed in "${primary?.name}"`);
        });
        console.log();
    }

    console.log(`   Processing ${primarySubjects.length} primary subjects...`);

    // Mark secondary subjects before parallel processing
    for (const subject of subjects) {
        if (subject.discussedIn !== null) {
            subject.speakerContributions = [];
        }
    }

    let completedCount = 0;
    await withPhaseSpan('Phase 2: Speaker Contributions', () => Promise.all(
        subjects.filter(s => s.discussedIn === null).map(async (subject) => {
            console.log(`   Processing subject: "${subject.name}"`);
            const result = await generateSpeakerContributions(
                subject,
                allUtteranceStatuses,
                compressedRequest.transcript,
                idCompressor,
                request.administrativeBodyName,
                request.cityLanguage
            );
            subject.speakerContributions = result.contributions;
            phase2Usage = addUsage(phase2Usage, result.usage);
            if (phase2Model === undefined) {
                phase2Model = result.resolvedModel;
                phase2Batch = result.batchMode;
            }
            completedCount++;
            onProgress("speaker_contributions", completedCount / primarySubjects.length);
            console.log(`      → [${completedCount}/${primarySubjects.length}] Generated ${result.contributions.length} speaker contributions for "${subject.name}"`);
        })
    ));

    console.log(`✅ Speaker contributions complete for ${subjects.length} subjects`);
    logUsage('Phase 2 tokens', phase2Usage);

    // Phase 2.5: the description and the notification importance of every discussed subject, from
    // all its speech. It runs beside the enrichment, which still reads the Phase 1 description.
    const descriptionsDone = withPhaseSpan('Phase 2.5: Subject Descriptions', () => writeSubjectDescriptions(
        subjects,
        allUtteranceStatuses,
        compressedRequest.transcript,
        new Map((request.people ?? []).map(p => [idCompressor.addLongId(p.id), p])),
        new Map(compressedRequest.existingSubjects.filter(s => s.description).map(s => [s.id, s.description])),
        request.administrativeBodyName,
        request.cityLanguage
    ));

    // Phase 3: Enrichment (geocode, context, final summary, importance)
    console.log('');
    console.log('🔍 PHASE 3: Enrichment (geocoding, context, summaries)');
    onProgress("enrichment", 0);
    let phase3Usage = NO_USAGE;
    let phase3Model: string | undefined;
    let phase3Batch: boolean | undefined;
    const enrichmentResults = await withPhaseSpan('Phase 3: Enrichment', () => Promise.all(
        subjects.map((s, i) => {
            return enrichSubject(s, request.cityName, request.cityLanguage, request.country, request.administrativeBodyName, request.date).then(result => {
                console.log(`   Enriched subject ${i + 1}/${subjects.length}: "${result.result.name}"`);
                onProgress("enrichment", (i + 1) / subjects.length);
                return result;
            });
        })
    ));

    // Extract enriched subjects and accumulate usage
    const enrichedSubjects = enrichmentResults.map(r => {
        phase3Usage = addUsage(phase3Usage, r.usage);
        if (phase3Model === undefined) {
            phase3Model = r.resolvedModel;
            phase3Batch = r.batchMode;
        }
        return r.result;
    });

    console.log(`✅ Enrichment complete for ${enrichedSubjects.length} subjects`);
    logUsage('Phase 3 tokens', phase3Usage);

    const descriptions = await descriptionsDone;
    // Both steps keep going when one call fails, and no progress report follows them.
    throwIfCancelled();
    applyWrittenSubjects(enrichedSubjects, subjects, descriptions.written);
    console.log(`✅ Descriptions and importance written for ${descriptions.written.size} discussed subjects`);
    logUsage('Phase 2.5 tokens', descriptions.usage);

    // Detailed subject logging
    console.log('');
    console.log('═══════════════════════════════════════════════════════════');
    console.log('📋 FINAL SUBJECTS DETAIL');
    console.log('═══════════════════════════════════════════════════════════');

    enrichedSubjects.forEach((subject, idx) => {
        console.log('');
        console.log(`${idx + 1}. "${subject.name}"`);
        console.log(`   ID: ${subject.id}`);
        console.log(`   Agenda: ${subject.agendaItemIndex}`);
        console.log(`   Importance: ${subject.topicImportance} / ${subject.proximityImportance}`);
        console.log(`   Topic: ${subject.topicLabel || 'none'}`);
        console.log(`   Location: ${subject.location?.text || 'none'}`);

        console.log(`\n   📝 Description (${subject.description.length} chars):`);
        console.log(`   ${subject.description}`);

        // Count utterances per party for this subject
        const subjectUtteranceIds = new Set(
            allUtteranceStatuses
                .filter(s => s.subjectId === subject.id && s.status === DiscussionStatus.SUBJECT_DISCUSSION)
                .map(s => s.utteranceId)
        );
        const utterancesByParty: Record<string, number> = {};

        for (const segment of compressedRequest.transcript) {
            for (const utterance of segment.utterances) {
                if (subjectUtteranceIds.has(utterance.utteranceId)) {
                    const party = segment.speakerParty || 'Χωρίς Παράταξη';
                    utterancesByParty[party] = (utterancesByParty[party] || 0) + 1;
                }
            }
        }

        if (Object.keys(utterancesByParty).length > 0) {
            console.log(`\n   🗳️  Utterances by Party:`);
            const sortedParties = Object.entries(utterancesByParty).sort((a, b) => b[1] - a[1]);
            sortedParties.forEach(([party, count]) => {
                console.log(`      • ${party}: ${count} utterances`);
            });
        }

        if (subject.speakerContributions.length > 0) {
            console.log(`\n   💬 Speaker Contributions (${subject.speakerContributions.length}):`);
            subject.speakerContributions.forEach((contrib, cIdx) => {
                console.log(`      ${cIdx + 1}. Speaker ${contrib.speakerId}:`);
                console.log(`         ${contrib.text}`);
            });
        } else {
            console.log(`\n   💬 No speaker contributions`);
        }

        console.log('   ───────────────────────────────────────────────────────────');
    });

    console.log('');
    console.log('═══════════════════════════════════════════════════════════');

    // Phase 4: Validate utterance statuses (already generated by LLM)
    console.log('');
    console.log('📋 PHASE 4: Utterance Status Validation');

    console.log(`✅ Utterance statuses already generated by LLM: ${allUtteranceStatuses.length}`);

    // Verify distribution of utterances across subjects
    const utterancesBySubjectId = new Map<string, number>();
    allUtteranceStatuses.forEach(u => {
        if (u.status === DiscussionStatus.SUBJECT_DISCUSSION && u.subjectId) {
            utterancesBySubjectId.set(u.subjectId, (utterancesBySubjectId.get(u.subjectId) || 0) + 1);
        }
    });

    console.log('');
    console.log('🔍 Utterance distribution verification:');
    console.log(`   • Total SUBJECT_DISCUSSION utterances: ${allUtteranceStatuses.filter(u => u.status === DiscussionStatus.SUBJECT_DISCUSSION).length}`);
    console.log(`   • Unique subjects with utterances: ${utterancesBySubjectId.size}`);

    if (utterancesBySubjectId.size > 0) {
        console.log('   • Distribution per subject:');
        utterancesBySubjectId.forEach((count, subjectId) => {
            const subject = enrichedSubjects.find(s => s.id === subjectId);
            console.log(`      - ${count} utterances: ${subject?.name || subjectId}`);
        });
    }

    console.log('');
    console.log('🎯 FINAL RESULTS:');
    console.log(`   • Speaker segment summaries: ${speakerSegmentSummaries.length}`);
    console.log(`   • Subjects: ${enrichedSubjects.length}`);
    console.log(`   • Utterance discussion statuses: ${allUtteranceStatuses.length}`);
    enrichedSubjects.forEach((s, i) => {
        console.log(`      ${i + 1}. "${s.name}" (${s.speakerContributions.length} contributions, importance: ${s.topicImportance}/${s.proximityImportance})`);
    });

    // Calculate and display total token usage
    logMultiPhaseUsage('📊 TOTAL TOKEN USAGE', [
        { label: 'Phase 1 (Batch Processing)', usage: phase1Usage, resolvedModel: phase1Model, batchMode: phase1Batch },
        { label: 'Phase 1.5 (Subject Merge)', usage: phase1_5Usage, resolvedModel: phase1_5Model, batchMode: phase1_5Batch },
        { label: 'Phase 2 (Speaker Contributions)', usage: phase2Usage, resolvedModel: phase2Model, batchMode: phase2Batch },
        { label: 'Phase 2.5 (Subject Descriptions)', usage: descriptions.usage, resolvedModel: descriptions.resolvedModel, batchMode: descriptions.batchMode },
        { label: 'Phase 3 (Enrichment)', usage: phase3Usage, resolvedModel: phase3Model, batchMode: phase3Batch }
    ]);
    console.log(`✅ SUMMARIZE TASK COMPLETED [${meetingId}]`);
    console.log('═══════════════════════════════════════════════════════════');

    return decompressIds({
        speakerSegmentSummaries,
        subjects: enrichedSubjects,
        utteranceDiscussionStatuses: allUtteranceStatuses
    }, idCompressor);
};

// Enrichment phase
async function enrichSubject(
    subject: SubjectInProgress,
    cityName: string,
    cityLanguage: CityLanguage,
    country: CountryCode | undefined,
    administrativeBodyName: string,
    date: string
): Promise<ResultWithUsage<Subject>> {
    const input: EnrichmentInput = {
        name: subject.name,
        description: subject.description,
        locationText: subject.locationText,
        topicImportance: subject.topicImportance,
        proximityImportance: subject.proximityImportance,
        topicLabel: subject.topicLabel,
        agendaItemIndex: subject.agendaItemIndex ?? "OUT_OF_AGENDA",
        introducedByPersonId: subject.introducedByPersonId,
        speakerContributions: subject.speakerContributions,
        withdrawn: subject.withdrawn,
        discussedIn: subject.discussedIn
    };

    return enrichSubjectData(input, subject.id, {
        cityName,
        cityLanguage,
        country,
        administrativeBodyName,
        date
    });
}
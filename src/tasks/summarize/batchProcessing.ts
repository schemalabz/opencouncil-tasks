/**
 * Batch processing functions for the summarize task.
 * Handles stateful processing of transcript batches with conversation state management.
 */

import Anthropic from '@anthropic-ai/sdk';
import { abortableSleep, batchFirstEnabled, getTaskControl, throwIfCancelled } from '../../lib/taskControl.js';
import { CityLanguage, DiscussionStatus, TopicLabelInfo } from "../../types.js";
import { IdCompressor, formatTokenCount, generateSubjectUUID } from "../../utils.js";
import { aiChat, addUsage, NO_USAGE, classifyTransientError, logToFile, type UsageStats } from "../../lib/ai.js";
import { getBatchProcessingSystemPrompt } from "./prompts.js";
import {
    CompressedTranscript,
    SubjectInProgress,
    BatchProcessingResult,
    UtteranceStatus
} from "./types.js";
import {
    splitTranscript,
    initializeSubjectsFromExisting,
    carryImportance,
    subjectsOmittedFromBatch,
    getStatusEmoji,
    isDegenerateBatch
} from "./utils.js";

/**
 * Main unified batch processing function.
 * Processes transcript in batches, maintaining conversation state across batches.
 */
export async function processBatchesWithState(
    request: {
        transcript: CompressedTranscript;
        existingSubjects: any[];
        cityName: string;
        cityLanguage?: CityLanguage;
        date: string;
        topicLabels: TopicLabelInfo[];
        administrativeBodyName?: string;
        requestedSubjects?: string[];
        additionalInstructions?: string;
    },
    idCompressor: IdCompressor,
    onProgress: (stage: string, progress: number) => void
): Promise<{
    speakerSegmentSummaries: BatchProcessingResult['segmentSummaries'];
    subjects: SubjectInProgress[];
    allUtteranceStatuses: UtteranceStatus[];
} & UsageStats> {
    const BATCH_INPUT_CHAR_LIMIT = 120_000;
    const batches = splitTranscript(request.transcript, BATCH_INPUT_CHAR_LIMIT);

    let conversationState = {
        subjects: initializeSubjectsFromExisting(request.existingSubjects),
        allUtteranceStatuses: [] as UtteranceStatus[],
        meetingProgressSummary: undefined as string | undefined  // Meeting context for next batch
    };

    const allSummaries: BatchProcessingResult['segmentSummaries'] = [];
    let totalUsage = NO_USAGE;
    let resolvedModel: string | undefined;
    let batchMode: boolean | undefined;
    const batchStats: Array<{ segments: number; utterances: number; inputChars: number; outputTokens: number; maxTokens: number }> = [];

    const MAX_BATCH_RETRIES = 3;
    const BATCH_RETRY_DELAY_MS = 5 * 60 * 1000; // 5 minutes

    console.log(`Processing ${batches.length} batches...`);

    for (let i = 0; i < batches.length; i++) {
        onProgress("batch_processing", i / batches.length);
        console.log('');
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
        console.log(`📦 BATCH ${i + 1}/${batches.length}`);
        console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);

        // Log batch composition
        const batchSegments = batches[i].length;
        const batchUtterances = batches[i].reduce((sum: number, seg: any) => sum + (seg.utterances?.length || 0), 0);
        const batchInputChars = JSON.stringify(batches[i]).length;
        console.log(`   📐 Batch composition: ${batchSegments} segments, ${batchUtterances} utterances, ${(batchInputChars / 1000).toFixed(1)}K input chars`);

        // Verbose input breakdown to ai.log
        const speakerCounts = new Map<string, number>();
        for (const seg of batches[i] as any[]) {
            const name = seg.speakerName || 'Unknown';
            speakerCounts.set(name, (speakerCounts.get(name) || 0) + (seg.utterances?.length || 0));
        }
        await logToFile(`Batch ${i + 1}/${batches.length} input breakdown`, {
            segments: batchSegments,
            utterances: batchUtterances,
            inputChars: batchInputChars,
            existingSubjects: conversationState.subjects.length,
            existingSubjectsChars: JSON.stringify(conversationState.subjects).length,
            speakers: Object.fromEntries([...speakerCounts.entries()].sort((a, b) => b[1] - a[1])),
        });

        // Show previous meeting progress summary if available
        if (conversationState.meetingProgressSummary) {
            console.log(`📋 Meeting progress context:`);
            console.log(`   ${conversationState.meetingProgressSummary}`);
        } else {
            console.log(`🆕 Starting first batch (no previous context)`);
        }

        let batchResult: BatchProcessingResult;
        let batchUsage: Anthropic.Messages.Usage;
        let batchMaxTokens: number;

        for (let attempt = 1; ; attempt++) {
            try {
                const response = await processSingleBatch(
                    batches[i],
                    i,
                    batches.length,
                    conversationState,
                    {
                        cityName: request.cityName,
                        cityLanguage: request.cityLanguage,
                        date: request.date,
                        topicLabels: request.topicLabels,
                        administrativeBodyName: request.administrativeBodyName,
                        requestedSubjects: request.requestedSubjects,
                        additionalInstructions: request.additionalInstructions
                    },
                    conversationState.meetingProgressSummary
                );
                batchResult = response.result;
                batchUsage = response.usage;
                batchMaxTokens = response.maxTokens;
                // Validate the model output before it may advance the state.
                // A degenerate result (see isDegenerateBatch) is retried like
                // a transient failure, on any batch index: accepting it loses
                // the subjects this batch touched for good. The conversation
                // state is untouched, so the retry sees the same subjects.
                if (isDegenerateBatch(batchResult)) {
                    const discussionUtterances = batchResult.utteranceStatuses.filter(s => s.status === DiscussionStatus.SUBJECT_DISCUSSION).length;
                    if (attempt <= MAX_BATCH_RETRIES) {
                        console.error(`\n   🚨 DEGENERATE BATCH: LLM returned 0 subjects but ${discussionUtterances} SUBJECT_DISCUSSION utterances`);
                        console.log(`\n⚠️  Batch ${i + 1}/${batches.length} was degenerate (attempt ${attempt}/${MAX_BATCH_RETRIES}), retrying in ${BATCH_RETRY_DELAY_MS / 1000}s...`);
                        await abortableSleep(BATCH_RETRY_DELAY_MS, getTaskControl()?.cancel.signal);
                        throwIfCancelled();
                        continue;
                    }
                    throw new Error(`Batch ${i + 1}/${batches.length} returned no subjects for ${discussionUtterances} SUBJECT_DISCUSSION utterances after ${attempt} attempts; refusing to accept a degenerate batch result`);
                }
                if (resolvedModel === undefined) {
                    resolvedModel = response.resolvedModel;
                    batchMode = response.batchMode;
                }
                break;
            } catch (e) {
                if (i > 0 && classifyTransientError(e) && attempt <= MAX_BATCH_RETRIES) {
                    console.log(`\n⚠️  Batch ${i + 1}/${batches.length} failed (attempt ${attempt}/${MAX_BATCH_RETRIES}), retrying in ${BATCH_RETRY_DELAY_MS / 1000}s...`);
                    console.log(`   Previous batch progress (${i} batches) preserved.`);
                    await abortableSleep(BATCH_RETRY_DELAY_MS, getTaskControl()?.cancel.signal);
                    throwIfCancelled();
                    continue;
                }
                throw e;
            }
        }

        // Accumulate token usage
        totalUsage = addUsage(totalUsage, batchUsage);
        const utilization = (batchUsage.output_tokens / batchMaxTokens * 100).toFixed(1);
        const tokensPerUtterance = batchUtterances > 0 ? (batchUsage.output_tokens / batchUtterances).toFixed(0) : 'N/A';
        console.log(`   📊 Batch tokens: ${formatTokenCount(batchUsage.input_tokens)} input, ${formatTokenCount(batchUsage.output_tokens)} output (${utilization}% of ${formatTokenCount(batchMaxTokens)} limit, ~${tokensPerUtterance} tokens/utterance)`);

        // Output breakdown — helps identify which component drives output size
        const uttStatusChars = JSON.stringify(batchResult.utteranceStatuses).length;
        const subjectsChars = JSON.stringify(batchResult.subjects).length;
        const segSummChars = JSON.stringify(batchResult.segmentSummaries).length;
        const totalOutputChars = uttStatusChars + subjectsChars + segSummChars;
        console.log(`   📊 Output breakdown: utteranceStatuses ${(uttStatusChars/1000).toFixed(0)}K (${(uttStatusChars*100/totalOutputChars).toFixed(0)}%), subjects ${(subjectsChars/1000).toFixed(0)}K (${(subjectsChars*100/totalOutputChars).toFixed(0)}%), segmentSummaries ${(segSummChars/1000).toFixed(0)}K (${(segSummChars*100/totalOutputChars).toFixed(0)}%)`);

        // Verbose per-subject breakdown to ai.log for capacity analysis
        const subjectDetails = batchResult.subjects.map(s => ({
            id: s.id,
            name: s.name,
            descriptionChars: s.description?.length || 0,
            contributionCount: s.speakerContributions?.length || 0,
            contributionChars: JSON.stringify(s.speakerContributions || []).length,
            totalChars: JSON.stringify(s).length,
        }));
        await logToFile(`Batch ${i + 1}/${batches.length} output breakdown`, {
            utteranceStatuses: { count: batchResult.utteranceStatuses.length, chars: uttStatusChars },
            segmentSummaries: { count: batchResult.segmentSummaries.length, chars: segSummChars },
            subjects: { count: batchResult.subjects.length, chars: subjectsChars, details: subjectDetails },
            totalOutputChars,
        });
        batchStats.push({ segments: batchSegments, utterances: batchUtterances, inputChars: batchInputChars, outputTokens: batchUsage.output_tokens, maxTokens: batchMaxTokens });

        // Degenerate results never reach here: they are retried or rejected
        // in the attempt loop above, before any state advances.

        allSummaries.push(...batchResult.segmentSummaries);
        carryImportance(batchResult.subjects, conversationState.subjects);

        // Register any new subject IDs from the LLM in the IdCompressor
        // This is critical for subjects created dynamically during batch processing
        const idMapping = new Map<string, string>(); // old ID -> new ID
        for (const subject of batchResult.subjects) {
            // Check if this ID is already registered in the IdCompressor
            if (!idCompressor.hasShortId(subject.id)) {
                // ID doesn't exist - this is a NEW subject created by the LLM
                // Generate a UUID for it and register the mapping
                const uuid = generateSubjectUUID({
                    name: subject.name,
                    description: subject.description,
                    agendaItemIndex: subject.agendaItemIndex
                });

                // Register the mapping: uuid (long) -> compressed ID (short)
                const properShortId = idCompressor.addLongId(uuid);

                // Track the ID change so we can update utterance statuses
                const oldId = subject.id;
                idMapping.set(oldId, properShortId);

                // Update the subject ID to use the proper compressed ID
                subject.id = properShortId;

                console.log(`   📝 Registered new subject ID: "${subject.name}" - ${oldId} -> ${properShortId}`);
            }
        }

        // Update utterance statuses to use the corrected subject IDs
        let statusIdsUpdated = 0;
        for (const status of batchResult.utteranceStatuses) {
            if (status.subjectId && idMapping.has(status.subjectId)) {
                status.subjectId = idMapping.get(status.subjectId)!;
                statusIdsUpdated++;
            }
        }
        if (statusIdsUpdated > 0) {
            console.log(`   🔄 Updated ${statusIdsUpdated} utterance status subjectIds to use proper compressed IDs`);
        }

        // Update discussedIn references to use the corrected subject IDs
        let discussedInUpdated = 0;
        for (const subject of batchResult.subjects) {
            if (subject.discussedIn && idMapping.has(subject.discussedIn)) {
                const oldDiscussedIn = subject.discussedIn;
                subject.discussedIn = idMapping.get(subject.discussedIn)!;
                console.log(`   🔄 Updated discussedIn for "${subject.name}": ${oldDiscussedIn} -> ${subject.discussedIn}`);
                discussedInUpdated++;
            }
        }
        if (discussedInUpdated > 0) {
            console.log(`   🔄 Updated ${discussedInUpdated} subject discussedIn references to use proper compressed IDs`);
        }

        // VALIDATION: Preserve introducedByPersonId from existing subjects
        // Bug fix: LLM often changes introducers to the chair who merely announces the subject
        console.log(`\n   🔒 Preserving introducers from existing subjects...`);
        const previousSubjects = conversationState.subjects;
        for (const subject of batchResult.subjects) {
            const previousSubject = previousSubjects.find(s => s.id === subject.id);
            if (previousSubject && previousSubject.introducedByPersonId !== null) {
                if (subject.introducedByPersonId !== previousSubject.introducedByPersonId) {
                    console.warn(`      ⚠️  LLM changed introducer for "${subject.name}"`);
                    console.warn(`         Original: ${previousSubject.introducedByPersonId}`);
                    console.warn(`         LLM changed to: ${subject.introducedByPersonId}`);
                    console.warn(`         → Restoring original introducer`);
                    subject.introducedByPersonId = previousSubject.introducedByPersonId;
                }
            }
        }

        // VALIDATION: Verify ALL utterance status subject IDs are registered in IdCompressor
        console.log(`\n   🔑 ID Registration Validation:`);
        const statusSubjectIds = new Set(batchResult.utteranceStatuses.map(s => s.subjectId).filter(Boolean));
        let hasUnregisteredIds = false;

        statusSubjectIds.forEach(sid => {
            const isRegistered = idCompressor.hasShortId(sid!);
            const subject = batchResult.subjects.find(s => s.id === sid);
            const subjectName = subject?.name || 'Unknown Subject';

            if (isRegistered) {
                console.log(`      ✓ ${sid} - "${subjectName}"`);
            } else {
                console.error(`      ✗ MISSING ${sid} - "${subjectName}"`);
                hasUnregisteredIds = true;
            }
        });

        if (hasUnregisteredIds) {
            console.error(`   ⚠️  WARNING: Found unregistered subject IDs in utterance statuses! This will cause issues.`);
            console.error(`   📋 All registered IDs:`, Array.from(idCompressor['shortIdToLong'].keys()));
        }

        const llmSubjectCount = batchResult.subjects.length;
        console.log(`\n✅ Batch ${i + 1} processed:`);
        console.log(`   • Subjects returned by LLM: ${llmSubjectCount}`);
        console.log(`   • Utterance statuses created in this batch: ${batchResult.utteranceStatuses.length}`);

        // Log all subjects returned by LLM
        console.log(`\n   📚 Subjects in this batch's response:`);
        batchResult.subjects.forEach((s, idx) => {
            console.log(`      ${idx + 1}. [${s.id}] "${s.name}"`);
        });

        // Log utterance status distribution (THIS BATCH ONLY)
        const statusCounts = new Map<string, number>();
        for (const status of batchResult.utteranceStatuses) {
            const key = `${status.status}${status.subjectId ? `:${status.subjectId}` : ''}`;
            statusCounts.set(key, (statusCounts.get(key) || 0) + 1);
        }

        console.log(`\n   📊 Utterance status distribution (this batch):`);
        console.log(`      Total utterances in this batch: ${batchResult.utteranceStatuses.length}`);

        // Group by status type for better organization
        const byStatus = new Map<DiscussionStatus, Array<{ subjectId: string | null; count: number }>>();

        for (const [key, count] of statusCounts.entries()) {
            const [statusStr, subjectId] = key.split(':');
            const status = statusStr as DiscussionStatus;
            if (!byStatus.has(status)) {
                byStatus.set(status, []);
            }
            byStatus.get(status)!.push({ subjectId: subjectId || null, count });
        }

        // Sort entries within each status by count (descending)
        for (const [status, entries] of byStatus.entries()) {
            entries.sort((a, b) => b.count - a.count);
        }

        // Display organized by status type
        const statusDisplayOrder: DiscussionStatus[] = [
            DiscussionStatus.PROCEDURAL_VOTE,
            DiscussionStatus.ATTENDANCE,
            DiscussionStatus.SUBJECT_DISCUSSION,
            DiscussionStatus.VOTE,
            DiscussionStatus.OTHER
        ];

        for (const status of statusDisplayOrder) {
            const entries = byStatus.get(status);
            if (!entries) continue;

            const statusEmoji = getStatusEmoji(status);
            const totalForStatus = entries.reduce((sum, e) => sum + e.count, 0);
            console.log(`      ${statusEmoji} ${status} (${totalForStatus} total):`);

            for (const entry of entries) {
                if (entry.subjectId) {
                    const subject = batchResult.subjects.find(s => s.id === entry.subjectId);
                    console.log(`         • "${subject?.name || 'Unknown'}" [${entry.subjectId}]: ${entry.count} utterances`);
                } else {
                    console.log(`         • (no subject): ${entry.count} utterances`);
                }
            }
        }

        // VALIDATION: Ensure utterance statuses don't point to secondary subjects
        console.log(`\n   🔗 Validating joint discussion subjects...`);
        const secondarySubjects = batchResult.subjects.filter(s => s.discussedIn !== null);

        if (secondarySubjects.length > 0) {
            console.log(`      Found ${secondarySubjects.length} secondary subjects in joint discussions:`);

            // Group by primary subject
            const groupedByPrimary = new Map<string, string[]>();
            for (const secondary of secondarySubjects) {
                if (!groupedByPrimary.has(secondary.discussedIn!)) {
                    groupedByPrimary.set(secondary.discussedIn!, []);
                }
                groupedByPrimary.get(secondary.discussedIn!)!.push(secondary.name);
            }

            // Log the groups
            groupedByPrimary.forEach((secondaries, primaryId) => {
                const primarySubject = batchResult.subjects.find(s => s.id === primaryId);
                console.log(`      Primary: "${primarySubject?.name}" (${primaryId})`);
                console.log(`         Secondary subjects: ${secondaries.join(', ')}`);
            });

            // Check for invalid utterance statuses pointing to secondary subjects
            const invalidStatuses = batchResult.utteranceStatuses.filter(s =>
                s.subjectId &&
                (s.status === DiscussionStatus.SUBJECT_DISCUSSION || s.status === DiscussionStatus.VOTE || s.status === DiscussionStatus.PROCEDURAL_VOTE) &&
                secondarySubjects.some(sub => sub.id === s.subjectId)
            );

            if (invalidStatuses.length > 0) {
                console.warn(`      ⚠️  CRITICAL: Found ${invalidStatuses.length} utterance statuses pointing to secondary subjects!`);
                console.warn(`      This violates the joint discussion model.`);

                for (const status of invalidStatuses) {
                    const secondary = secondarySubjects.find(s => s.id === status.subjectId);
                    const primary = batchResult.subjects.find(s => s.id === secondary?.discussedIn);

                    console.warn(`         Utterance ${status.utteranceId} points to secondary "${secondary?.name}"`);

                    // Validate that the primary subject exists before auto-correcting
                    if (!primary) {
                        console.error(`         ⚠️  Primary subject ${secondary?.discussedIn} not found! Keeping original subjectId.`);
                        continue;
                    }

                    console.warn(`         Should point to primary "${primary.name}" (${primary.id})`);
                    console.warn(`         → Auto-correcting to primary subject`);

                    // Auto-correct the status
                    status.subjectId = secondary!.discussedIn;
                }
            }
        }

        // Simple concatenation: just add all new utterance statuses to the accumulated list
        conversationState.allUtteranceStatuses.push(...batchResult.utteranceStatuses);

        // Log cumulative distribution across ALL batches processed so far
        console.log(`\n   📈 CUMULATIVE utterance status distribution (all batches so far):`);
        console.log(`      Total utterances across all batches: ${conversationState.allUtteranceStatuses.length}`);

        const cumulativeCounts = new Map<string, number>();
        for (const status of conversationState.allUtteranceStatuses) {
            const key = `${status.status}${status.subjectId ? `:${status.subjectId}` : ''}`;
            cumulativeCounts.set(key, (cumulativeCounts.get(key) || 0) + 1);
        }

        const cumulativeByStatus = new Map<DiscussionStatus, Array<{ subjectId: string | null; count: number }>>();
        for (const [key, count] of cumulativeCounts.entries()) {
            const [statusStr, subjectId] = key.split(':');
            const status = statusStr as DiscussionStatus;
            if (!cumulativeByStatus.has(status)) {
                cumulativeByStatus.set(status, []);
            }
            cumulativeByStatus.get(status)!.push({ subjectId: subjectId || null, count });
        }

        // Sort by count
        for (const entries of cumulativeByStatus.values()) {
            entries.sort((a, b) => b.count - a.count);
        }

        // Display top subjects per status
        const statusOrder: DiscussionStatus[] = [
            DiscussionStatus.PROCEDURAL_VOTE,
            DiscussionStatus.ATTENDANCE,
            DiscussionStatus.SUBJECT_DISCUSSION,
            DiscussionStatus.VOTE,
            DiscussionStatus.OTHER
        ];

        for (const status of statusOrder) {
            const entries = cumulativeByStatus.get(status);
            if (!entries) continue;

            const statusEmoji = getStatusEmoji(status);
            const totalForStatus = entries.reduce((sum, e) => sum + e.count, 0);
            console.log(`      ${statusEmoji} ${status}: ${totalForStatus} utterances`);

            // Show top 5 subjects for SUBJECT_DISCUSSION
            if (status === DiscussionStatus.SUBJECT_DISCUSSION) {
                const subjectEntries = entries.filter(e => e.subjectId !== null).slice(0, 5);
                subjectEntries.forEach(entry => {
                    const subject = conversationState.subjects.find(s => s.id === entry.subjectId);
                    console.log(`         • "${subject?.name || 'Unknown'}" [${entry.subjectId}]: ${entry.count} utterances`);
                });
                if (entries.filter(e => e.subjectId !== null).length > 5) {
                    console.log(`         • ... and ${entries.filter(e => e.subjectId !== null).length - 5} more subjects`);
                }
            }

            // Show all subjects for VOTE (usually not many)
            if (status === DiscussionStatus.VOTE) {
                entries.forEach(entry => {
                    if (entry.subjectId) {
                        const subject = conversationState.subjects.find(s => s.id === entry.subjectId);
                        console.log(`         • "${subject?.name || 'Unknown'}" [${entry.subjectId}]: ${entry.count} utterances`);
                    } else {
                        console.log(`         • ⚠️  (no subject - INVALID): ${entry.count} utterances`);
                    }
                });
            }

            // Show all for PROCEDURAL_VOTE (urgency/withdrawal votes)
            if (status === DiscussionStatus.PROCEDURAL_VOTE) {
                entries.forEach(entry => {
                    if (entry.subjectId) {
                        const subject = conversationState.subjects.find(s => s.id === entry.subjectId);
                        const withdrawn = subject?.withdrawn ? ' [withdrawn]' : '';
                        console.log(`         • "${subject?.name || 'Unknown'}" [${entry.subjectId}]${withdrawn}: ${entry.count} utterances`);
                    } else {
                        console.log(`         • (no subject): ${entry.count} utterances`);
                    }
                });
            }
        }

        // VALIDATION: Ensure all existing subjects are preserved, even if this batch left them out
        // Bug fix: Undiscussed agenda items were being dropped
        console.log(`\n   📋 Checking for subjects this batch left out...`);
        const omittedSubjects = subjectsOmittedFromBatch(conversationState.subjects, batchResult.subjects);

        if (omittedSubjects.length > 0) {
            console.log(`      Found ${omittedSubjects.length} subjects this batch left out - preserving:`);
            for (const subject of omittedSubjects) {
                console.log(`         • "${subject.name}" (ID: ${subject.id})`);
                batchResult.subjects.push(subject);
            }
        }

        conversationState = {
            subjects: batchResult.subjects,
            allUtteranceStatuses: conversationState.allUtteranceStatuses,  // Accumulated across all batches
            meetingProgressSummary: batchResult.meetingProgressSummary  // Pass forward for next batch
        };

        console.log(`   📦 Batch ${i + 1} subjects: ${llmSubjectCount} from LLM → ${conversationState.subjects.length} after preservation`);

        // Log meeting progress summary if generated
        if (batchResult.meetingProgressSummary) {
            console.log(`\n   📋 Meeting progress summary for next batch:`);
            console.log(`      ${batchResult.meetingProgressSummary}`);
        }
    }

    // Log batch capacity summary
    if (batchStats.length > 0) {
        const totalUtterances = batchStats.reduce((sum, s) => sum + s.utterances, 0);
        const totalOutputTokens = batchStats.reduce((sum, s) => sum + s.outputTokens, 0);
        const tightest = batchStats.reduce((max, s, i) => {
            const util = s.outputTokens / s.maxTokens;
            return util > max.util ? { index: i, util } : max;
        }, { index: 0, util: 0 });

        console.log('');
        console.log(`📊 Batch capacity: tightest batch ${tightest.index + 1}/${batchStats.length} (${(tightest.util * 100).toFixed(1)}% of limit, ${batchStats[tightest.index].utterances} utterances), avg ~${totalUtterances > 0 ? (totalOutputTokens / totalUtterances).toFixed(0) : 'N/A'} output tokens/utterance`);
    }

    return {
        speakerSegmentSummaries: allSummaries,
        subjects: conversationState.subjects,
        allUtteranceStatuses: conversationState.allUtteranceStatuses,
        usage: totalUsage,
        resolvedModel,
        batchMode
    };
}

/**
 * Process a single batch with AI.
 * Generates segment summaries, utterance statuses, and updates subjects.
 */
export async function processSingleBatch(
    batch: any[],
    batchIndex: number,
    totalBatches: number,
    conversationState: { subjects: SubjectInProgress[] },
    metadata: {
        cityName: string;
        cityLanguage?: CityLanguage;
        date: string;
        topicLabels: TopicLabelInfo[];
        administrativeBodyName?: string;
        requestedSubjects?: string[];
        additionalInstructions?: string;
    },
    previousMeetingProgressSummary?: string
): Promise<{ result: BatchProcessingResult; maxTokens: number } & UsageStats> {
    const systemPrompt = getBatchProcessingSystemPrompt(metadata);
    if (batchIndex === 0) {
        console.log(`   📏 System prompt: ${(systemPrompt.length / 1000).toFixed(1)}K chars`);
    }

    // Create context summary
    const progressSummary = batchIndex === 0
        ? "Αυτό είναι το ΠΡΩΤΟ batch της συνεδρίασης (αρχή συνεδρίασης)."
        : batchIndex === totalBatches - 1
        ? `Αυτό είναι το ΤΕΛΕΥΤΑΙΟ batch της συνεδρίασης (batch ${batchIndex + 1}/${totalBatches}).`
        : `Αυτό είναι το batch ${batchIndex + 1}/${totalBatches} της συνεδρίασης (μέση πορεία).`;

    const meetingContextSummary = previousMeetingProgressSummary ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ΠΛΑΙΣΙΟ ΣΥΝΕΔΡΙΑΣΗΣ (από προηγούμενο batch)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${previousMeetingProgressSummary}

Χρησιμοποίησε αυτό το πλαίσιο για να κατανοήσεις που βρίσκεται η συνεδρίαση και να ταξινομήσεις σωστά τα utterances.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

` : '';

    const userPrompt = `
${progressSummary}

${meetingContextSummary}
Το απόσπασμα της συνεδρίασης είναι το εξής:
${JSON.stringify(batch, null, 2)}

${metadata.requestedSubjects && metadata.requestedSubjects.length > 0 ?
            `Αν στο παραπάνω transcript αναφέρεται κάποιο από τα ακόλουθα θέματα, είναι σημαντικό να το συμπεριλάβεις: ${metadata.requestedSubjects.join(', ')}` : ''}

Η τρέχουσα λίστα subjects (χρησιμοποίησε το ίδιο ID και ΔΙΑΤΗΡΗΣΕ τα type/agendaItemIndex/introducedByPersonId/discussedIn/withdrawn):
${JSON.stringify(conversationState.subjects.map(s => ({
                id: s.id,
                name: s.name,
                description: s.description,
                type: s.type,
                agendaItemIndex: s.agendaItemIndex,
                introducedByPersonId: s.introducedByPersonId,
                discussedIn: s.discussedIn,
                ...(s.withdrawn ? { withdrawn: true } : {})
            })), null, 2)}
`;

    const response = await aiChat<BatchProcessingResult>({
        model: "claude-opus-4-7",
        maxTokens: 128000,
        batchFirst: batchFirstEnabled(),
        label: `batch-processing:${batchIndex + 1}/${totalBatches}`,
        systemPrompt,
        userPrompt,
        outputFormat: {
            type: "json_schema",
            schema: {
                type: "object",
                properties: {
                    segmentSummaries: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                id: { type: "string" },
                                summary: { type: "string" },
                                labels: { type: "array", items: { type: "string" } },
                                type: { type: "string", enum: ["SUBSTANTIAL", "PROCEDURAL"] }
                            },
                            required: ["id", "summary", "labels", "type"],
                            additionalProperties: false
                        }
                    },
                    subjects: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                id: { type: "string" },
                                type: { type: "string", enum: ["IN_AGENDA", "BEFORE_AGENDA", "OUT_OF_AGENDA"] },
                                agendaItemIndex: { type: ["number", "string"] },
                                name: { type: "string" },
                                description: { type: "string" },
                                introducedByPersonId: { type: ["string", "null"] },
                                locationText: { type: ["string", "null"] },
                                topicLabel: { type: ["string", "null"] },
                                discussedIn: { type: ["string", "null"] },
                                withdrawn: { type: "boolean" }
                                // speakerContributions is generated in Phase 2; including it here wasted tokens and triggered degenerate output.
                            },
                            required: ["id", "type", "agendaItemIndex", "name", "description", "introducedByPersonId", "locationText", "topicLabel", "discussedIn"],
                            additionalProperties: false
                        }
                    },
                    utteranceStatuses: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                utteranceId: { type: "string" },
                                status: { type: "string", enum: ["ATTENDANCE", "SUBJECT_DISCUSSION", "PROCEDURAL_VOTE", "VOTE", "OTHER"] },
                                subjectId: { type: ["string", "null"] }
                            },
                            required: ["utteranceId", "status", "subjectId"],
                            additionalProperties: false
                        }
                    },
                    meetingProgressSummary: { type: "string" }
                },
                required: ["segmentSummaries", "subjects", "utteranceStatuses"],
                additionalProperties: false
            }
        },
        cacheSystemPrompt: true  // Cache system prompt across batches
    });

    for (const subject of response.result.subjects) {
        subject.speakerContributions = [];
    }

    return { result: response.result, usage: response.usage, maxTokens: response.maxTokens!, resolvedModel: response.resolvedModel, batchMode: response.batchMode };
}

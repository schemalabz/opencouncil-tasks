import { Diarization, Utterance, SpeakerIdentificationResult, DiarizationSpeaker } from "../types.js";

export class DiarizationManager {
    private diarization: Diarization;
    private speakerMap: Map<string, number>;  // Maps diarization speaker IDs to numeric IDs
    private speakerIdentificationMap: Map<number, SpeakerIdentificationResult>;  // Maps numeric IDs to speaker info
    private totalDrift: number;
    private nearestFallbackCount: number;

    constructor(diarization: Diarization, speakers: DiarizationSpeaker[]) {
        this.diarization = diarization;
        this.speakerIdentificationMap = new Map();
        this.speakerMap = this.buildSpeakerMaps(speakers);
        this.totalDrift = 0;
        this.nearestFallbackCount = 0;
    }

    /**
     * Builds a mapping from diarization speaker IDs to sequential numbers
     * 
     * This ensures consistent speaker numbering regardless of
     * the speaker IDs returned by the diarization API
     */
    private buildSpeakerMaps(speakers: DiarizationSpeaker[]): Map<string, number> {
        const map = new Map<string, number>();
        let speakerNumber = 1;
        for (const speaker of speakers) {
            const speakerKey = speaker.match ?? speaker.speaker;
            if (!map.has(speakerKey)) {
                map.set(speakerKey, speakerNumber);
                // Store speaker identification info with the numeric ID as the speaker identifier
                this.speakerIdentificationMap.set(speakerNumber, { ...speaker, speaker: speakerNumber });
                speakerNumber++;
            }
        }
        return map;
    }

    private findDiarizationsContainingInterval(start: number, end: number): Diarization {
        return this.diarization.filter((d) => d.start <= start && d.end >= end);
    }

    private findClosestDiarizationForSpeaker(speaker: string, wordStart: number, wordEnd: number): { start: number; end: number; speaker: string; } {
        const diarizations = this.diarization.filter(d => d.speaker === speaker);

        const closest = diarizations.reduce((closest, current) => {
            if (current.start <= wordStart && current.end >= wordEnd) {
                // the diarization fully contains the word
                return current;
            }

            const closestTimeDifference = Math.abs(closest.start - wordStart) + Math.abs(closest.end - wordEnd);
            const currentTimeDifference = Math.abs(current.start - wordStart) + Math.abs(current.end - wordEnd);
            return currentTimeDifference < closestTimeDifference ? current : closest;
        });

        return closest;
    }

    private findSpeakersWithDriftForUtterance(utterance: Utterance): Array<{ speaker: number, drift: number }> {
        const speakersWithFullWordCoverage = new Set<string>();
        const speakersWithDrift: { [speaker: string]: number } = {};

        // Step 1: Find speakers with full word coverage
        for (const word of utterance.words) {
            const diarizations = this.findDiarizationsContainingInterval(word.start, word.end);
            for (const d of diarizations) {
                speakersWithFullWordCoverage.add(d.speaker);
            }
        }

        // Step 2: Compute drift for speakers with full word coverage
        for (const speaker of speakersWithFullWordCoverage) {
            let totalDrift = 0;
            for (const word of utterance.words) {
                const speakerDiarization = this.findClosestDiarizationForSpeaker(speaker, word.start, word.end);
                if (speakerDiarization.start <= word.start && speakerDiarization.end >= word.end) {
                    continue;
                }
                const drift = Math.pow(Math.abs(speakerDiarization.start - word.start), 2) +
                    Math.pow(Math.abs(speakerDiarization.end - word.end), 2);
                totalDrift += drift;
            }
            speakersWithDrift[speaker] = totalDrift;
        }

        return Array.from(speakersWithFullWordCoverage).map(speaker => ({
            speaker: this.speakerMap.get(speaker)!,
            drift: Math.sqrt(speakersWithDrift[speaker])
        }));
    }

    private findSpeakersForUtterance(utterance: Utterance): { speaker: number, drift: number }[] {
        return this.findSpeakersWithDriftForUtterance(utterance);
    }

    /**
     * Finds the diarization segment closest to the interval, preferring the one
     * with the largest temporal overlap, and falling back to the smallest gap
     * when no segment overlaps at all. `min(ends) - max(starts)` is the overlap
     * length when positive and the negated gap when the intervals are disjoint,
     * so maximizing it handles both regimes with one score.
     */
    private findNearestSegment(start: number, end: number): { segment: Diarization[number], gap: number } {
        const score = (d: Diarization[number]) => Math.min(d.end, end) - Math.max(d.start, start);
        const nearest = this.diarization.reduce((best, current) => score(current) > score(best) ? current : best);
        return { segment: nearest, gap: Math.max(0, -score(nearest)) };
    }

    public findBestSpeakerForUtterance(utterance: Utterance): { speaker: number, drift: number } {
        if (this.diarization.length === 0) {
            throw new Error("Cannot assign speakers: diarization is empty");
        }

        // First check for simple case - utterance overlaps with exactly one diarization segment
        const overlappingDiarizations = this.diarization.filter((d) => {
            return (d.start <= utterance.end && d.start >= utterance.start) || // starts in utterance
                (d.end <= utterance.end && d.end >= utterance.start) || // ends in utterance
                (d.start <= utterance.start && d.end >= utterance.end); // contains utterance
        });

        if (overlappingDiarizations.length === 1) {
            return {
                speaker: this.speakerMap.get(overlappingDiarizations[0].speaker)!,
                drift: 0
            };
        }

        // Complex case - compute drift for potential speaker matches
        const speakersWithDrift = this.findSpeakersWithDriftForUtterance(utterance);

        if (speakersWithDrift.length === 0) {
            // No segment fully contains any word of the utterance — typically a
            // short interjection whose word timestamps straddle segment
            // boundaries, or speech pyannote missed. Assign the nearest segment
            // instead of dropping the utterance: losing what was said (and who
            // said it) from the record is strictly worse than a nearby guess,
            // which the drift value keeps observable.
            const { segment, gap } = this.findNearestSegment(utterance.start, utterance.end);
            this.nearestFallbackCount++;
            this.totalDrift += gap;
            console.log(`Warning: No covering speaker for utterance "${utterance.text.slice(0, 40)}" (${formatTime(utterance.start)}-${formatTime(utterance.end)}), assigning nearest segment (speaker ${segment.speaker}, ${gap.toFixed(2)}s away)`);
            return {
                speaker: this.speakerMap.get(segment.speaker)!,
                drift: gap
            };
        }

        if (speakersWithDrift.length === 1) {
            return speakersWithDrift[0];
        }

        const best = speakersWithDrift.reduce((best, current) =>
            current.drift < best.drift ? current : best
        );

        this.totalDrift += best.drift;

        console.log(`Warning: Utterance "${utterance.text}" (${formatTime(utterance.start)}-${formatTime(utterance.end)}) has ${speakersWithDrift.length} speakers, picking the best one with cost ${best.drift}`);

        return best;
    }

    public getDriftCost(): number {
        return this.totalDrift;
    }

    public getNearestFallbackCount(): number {
        return this.nearestFallbackCount;
    }

    public getSpeakerInfo(): SpeakerIdentificationResult[] {
        return Array.from(this.speakerIdentificationMap.values());
    }
}

function formatTime(time: number): string {
    // returns hh:mm:ss
    const hours = Math.floor(time / 3600);
    const minutes = Math.floor((time % 3600) / 60);
    const seconds = Math.floor(time % 60);
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}
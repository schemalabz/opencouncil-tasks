import { AsyncResource } from 'node:async_hooks';
import dotenv from 'dotenv';
import { CallbackServer } from './CallbackServer.js';
import { Diarization, DiarizationSpeaker, DiarizeResult, Voiceprint } from '../types.js';
import { errorMessage } from './errorMessage.js';
import { TaskCancelledError, getTaskControl, isCancellation, throwIfCancelled, withTimeoutAndCancel } from './taskControl.js';

dotenv.config();
type PyannoteResponse = {
    jobId: string;
    status: string;
}
/** The id of a started job. An answer without one fails the task at once: the status of job "undefined" would be polled until the time limit. */
function startedJobId(kind: string, response: PyannoteResponse | null | undefined): string {
    const jobId = response?.jobId;
    if (typeof jobId !== 'string' || jobId === '') {
        throw new Error(`pyannote answered the start of the ${kind} job without a job id`);
    }
    return jobId;
}

const PYANNOTE_REQUEST_TIMEOUT_MS = 60_000;
/** The longest message or detail field of a rejection that a PyannoteHttpError shows. */
export const PYANNOTE_ERROR_FIELD_MAX_CHARS = 200;

/**
 * A pyannote API call that answered with an HTTP error. Holds the status and,
 * of the body, only a short `message` or `detail` field: a rejection can
 * repeat the request (the clip URL, the webhook URL, voiceprints).
 */
export class PyannoteHttpError extends Error {
    constructor(readonly status: number, readonly statusText: string, body: string) {
        const reason = rejectionReason(body);
        super(`pyannote answered HTTP ${status}${statusText ? ` ${statusText}` : ''}${reason ? `: ${reason}` : ''}`);
        this.name = 'PyannoteHttpError';
    }
}

function rejectionReason(body: string): string {
    let answer: unknown;
    try {
        answer = JSON.parse(body);
    } catch {
        return '';
    }
    if (typeof answer !== 'object' || answer === null) return '';
    for (const field of ['message', 'detail']) {
        const value: unknown = (answer as Record<string, unknown>)[field];
        if (typeof value === 'string' && value.length <= PYANNOTE_ERROR_FIELD_MAX_CHARS) return value;
    }
    return '';
}

export type IdentifyResponse = PyannoteResponse & {
    output: {
        identification: Diarization[number] & {
            diarizationSpeaker: string;
            match: string | null;
        }[]; // list of identification segments, not used in the current implementation
        voiceprints: DiarizationSpeaker[];
        diarization: Diarization; // subset of identification
        // Non-overlapping variant of `diarization`, present when the job was
        // requested with exclusive: true
        exclusiveDiarization?: Diarization;
    };
};

/**
 * Prefers the exclusive (non-overlapping) timeline over the standard one.
 *
 * Exclusive diarization partitions time between speakers, so downstream
 * utterance→speaker attribution never has to arbitrate between two segments
 * claiming the same instant (which is what standard diarization produces
 * whenever people talk over each other).
 */
export function pickDiarizationTimeline(output: Pick<IdentifyResponse['output'], 'diarization' | 'exclusiveDiarization'>): Diarization {
    if (output.exclusiveDiarization && output.exclusiveDiarization.length > 0) {
        return output.exclusiveDiarization;
    }
    console.warn('[Pyannote] exclusiveDiarization missing or empty in identify output, falling back to the overlapping timeline');
    return output.diarization;
}

type IdentifyRequest = {
    audioUrl: string;
    voiceprints: Voiceprint[];
    resolve: (response: IdentifyResponse) => void;
    reject: (error: Error) => void;
    /** The caller's async context: the queue may start the request from another task's. */
    scope: AsyncResource;
    /** Ends the queue's own listener on the cancel signal. The open request then listens itself. */
    stopQueueListener: () => void;
}

type VoiceprintResponse = PyannoteResponse & {
    output: {
        voiceprint: string;
    };
}

/**
 * The label of the placeholder voiceprint that a request without voiceprints
 * is sent with (see diarize). It names nobody: a match on it is no match.
 */
export const PLACEHOLDER_VOICEPRINT_LABEL = 'DUMMY_SPEAKER';

/**
 * Whether a diarization speaker's voiceprint entry is a match the task acts
 * on: a match on a real voiceprint, at or above the confidence threshold.
 * Pyannote may return matches with low confidence, so the threshold is ours.
 */
export function isValidMatch(entry: Pick<DiarizationSpeaker, 'match' | 'confidence'> | undefined, threshold: number): boolean {
    return !!entry?.match &&
        entry.match !== PLACEHOLDER_VOICEPRINT_LABEL &&
        entry.confidence[entry.match] >= threshold;
}

const PYANNOTE_MAX_CONCURRENT_DIARIZATIONS = parseInt(process.env.PYANNOTE_MAX_CONCURRENT_DIARIZATIONS || '5', 10);
const baseUrl = process.env.PYANNOTE_DIARIZE_API_URL;
const apiToken = process.env.PYANNOTE_API_TOKEN;

// Check if mock mode is enabled
const MOCK_ENABLED = process.env.MOCK_PYANNOTE === 'true';

export default class PyannoteDiarizer {
    private queue: IdentifyRequest[] = [];
    private activeDiarizations = 0;
    private static callbackServer: CallbackServer;
    private static instance: PyannoteDiarizer;
    private static readonly CONFIDENCE_THRESHOLD = 50; // Minimum confidence score required to consider a match valid

    public static getInstance(): PyannoteDiarizer {
        if (!PyannoteDiarizer.instance) {
            PyannoteDiarizer.instance = new PyannoteDiarizer();
        }
        return PyannoteDiarizer.instance;
    }

    constructor() {
        if (!PyannoteDiarizer.callbackServer) {
            PyannoteDiarizer.callbackServer = CallbackServer.getInstance();
        }
    }

    private generateMockVoiceprint(): string {
        const mockVector = Array(512).fill(0).map(() => Math.random() - 0.5);
        const float32Array = new Float32Array(mockVector);
        const buffer = float32Array.buffer;
        const bytes = new Uint8Array(buffer);
        const binary = bytes.reduce((acc, byte) => acc + String.fromCharCode(byte), '');
        const base64String = btoa(binary);

        return `MOCK_${base64String}`;
    }

    /**
     * Performs diarization and speaker identification on multiple audio segments.
     * 
     * Processes each segment separately, then combines results while
     * maintaining correct timestamp offsets. Uses identified speaker names 
     * when available; otherwise, prefixes diarization labels with segment numbers (e.g., SEG1:SpeakerA).
     */
    async diarize(audioSegments: { url: string, start: number }[], voiceprints?: Voiceprint[]): Promise<DiarizeResult> {
        if (!baseUrl || !apiToken) {
            throw new Error("PYANNOTE_DIARIZE_API_URL and PYANNOTE_API_TOKEN must be set in environment variables");
        }

        // TODO: Find a better way to handle the case where we don't have any voiceprints yet.
        // Currently using a pre-generated valid voiceprint because Pyannote's /identify endpoint
        // requires at least one valid voiceprint and rejects dummy/mock ones.
        // This is a temporary solution until we can either:
        // 1. Get Pyannote to accept diarization without voiceprints
        // 2. Implement a proper way to handle initial diarization before having any voiceprints
        const effectiveVoiceprints = voiceprints?.length ? voiceprints : [{
            personId: PLACEHOLDER_VOICEPRINT_LABEL,
            voiceprint: "mRCrvEmgdb7MDnY8eXxePluWCD56zj4+U0GkPh+9Rr/jL+Y8snUPPzKtND3GXY29dDusvZJdtb3cBGi+PaYdv38ddL0d+Ac9kNT3veIbIb5ESH8+1JtZPnL2sL52lno+XMKkPvSRID7DEbG94q9uPTrfmb4T4Qg/phLivfi8qb30WxE++MgXPfDw7TvwiEw8W+4yPm7lE77GiNu++mRdPTW1Iz0USBA/R2k3voAXFL4iHKg+2PX7PXocc77ahsA80qZiPVHWsDzyMsm+zUwSv0iUJz0+XZ49Ad0WP2sM1L0z5pS+gT4+PreVXL0auyi+kqzKvUrxPr7xyw0+moKqPbBLAT7sNYc+8H4gPVy5Yj03HJq9bG9tPt87ib3gVMU9egtJvq7CAD/CNHo+KO3lvTNfq7405zC9CPI+v8lLkj4oyHq+h63ivs70gL7DLZ0+Eb1RPgQMqb68Vw4/7skdPeOwFD4ffuq98CKdPuD+pj2sU6m82JPTvlPVkj4VJU++YNcvvubMoj4Ltha9/qWIPZi8er5EHlG+s3wpvikJgL5wEVY+zjgFPs5bjj4v9W492pWQPswTEj2p0sW9uyukPTRcpz2sHFe+3qbEvgrP171wy969XaLRPpCxdr7wJWG9xVmVPiXvn76zZKC9zqFtvrZlUj2k3YK+sM6OPpSl0T2fdTm+KpB2vii2dj7G6708eFICvhqjCT8hE2E+3lthPs4mbD5iRAS+lrdwPRvZ7D0e9uA+Gv89PgLpAr1Zhaa8nH59vsNSBL7j+4W+/sBOvj6sVL3cWNW8gjmRPqikhL6KWKa9NlRWvmto9D6lWx6+Hz53vujTpT1Y+ru9/5ZePb9oyz26eJ4+T6gmvhueqz4kscE904qevfYwKL5kThi94D5cvu3nrz1FxxE9nO1MvX4t5T2YKVw9an3LvYAMEDkIgUO+tD9ovXRQkL2myJs+npODvfI1v72ppEk+wh41veAneT6mCAk+jQAtPkFoI76+Xom+UZZ/vpWaqb7g4Ly+0IQQur5K9zxjQBy9IYKaPdirgTxPXRU+JCfIPXGhWD1rG+y+Ck2HvTXumz78NIg+rLZdPhjH3T7ZieI9L90cPoLSKL4XwlQ9KF0YPhzfGj857Vq89ueHPXqyiz5grh+9PdAovtpuCD6nXKM+kupHPTZckT5+GQc/SuvVPGwLK7565fi91gRDPb3XIT3D2PE+n2YWvywpAz1y6xO/YUnDPVVyizwR1pa9BWhAPTqOlr6aUMC+NztnPh4PnT7VN50+JYMCvmjFfD1DbNC9nDCZvJIBmzsLY9C9DukvPNx9sb3M0Ko+XVa8PRr9jz4fFV6+6oGtPjABjzxUsW0+eisevg=="
        }];

        // The app sends only the voiceprints of people who consented, so a
        // request may carry none: the diarization then names nobody.
        console.log(voiceprints?.length
            ? `Matching speakers against ${voiceprints.length} voiceprints`
            : 'No voiceprints in the request: diarizing with the placeholder voiceprint, no speaker will be matched');
        console.log(`Diarizing ${audioSegments.length} segments: ${audioSegments.map(({ url, start }) => `${url} (${start})`).join(', ')}`);
        const identificationPromises = audioSegments.map(({ url, start }) => this.identifySingle(url, effectiveVoiceprints));
        const identifications = await Promise.all(identificationPromises);
        return this.combineDiarizations(identifications.map((identification, index) => ({
            diarization: pickDiarizationTimeline(identification.output),
            voiceprints: identification.output.voiceprints,
            start: audioSegments[index].start
        })));
    }

    async identifySingle(audioUrl: string, voiceprints: Voiceprint[]): Promise<IdentifyResponse> {
        throwIfCancelled();
        return new Promise((resolve, reject) => {
            const cancelSignal = getTaskControl()?.cancel.signal;
            const onCancel = () => {
                this.queue = this.queue.filter(waiting => waiting !== request);
                reject(new TaskCancelledError('Cancelled in the diarization queue'));
            };
            const request: IdentifyRequest = {
                audioUrl,
                voiceprints,
                resolve,
                reject,
                scope: new AsyncResource('PyannoteIdentify'),
                stopQueueListener: () => cancelSignal?.removeEventListener('abort', onCancel),
            };
            this.queue.push(request);
            cancelSignal?.addEventListener('abort', onCancel, { once: true });
            this.processQueue();
        });
    }

    /**
     * Generates a voiceprint from an audio file
     */
    async generateVoiceprint(audioUrl: string): Promise<string> {
        if (MOCK_ENABLED) {
            console.log('[MOCK MODE] Generating mock voiceprint');
            return this.generateMockVoiceprint();
        }

        if (!baseUrl || !apiToken) {
            throw new Error("PYANNOTE_DIARIZE_API_URL and PYANNOTE_API_TOKEN must be set in environment variables");
        }

        // The clip's URL is public: whoever reads the log could fetch the person's voice.
        console.log('Generating voiceprint from an audio clip');

        const { callbackPromise, url: webhookUrl } = await PyannoteDiarizer.callbackServer.getCallback<VoiceprintResponse>({ timeoutMinutes: 10 });

        let response: PyannoteResponse;
        try {
            response = await this.request<PyannoteResponse>('POST', '/voiceprint', { url: audioUrl, webhook: webhookUrl });
        } catch (error) {
            if (isCancellation(error)) throw error;
            throw new Error(`Failed to start voiceprint generation: ${errorMessage(error)}`, { cause: error });
        }

        const jobId = startedJobId('voiceprint', response);
        console.log(`Awaiting voiceprint callback for job ${jobId} (${response.status})`);

        const statusCheckInterval = this.pollJobStatus('Voiceprint', jobId);

        let result: VoiceprintResponse;
        try {
            result = await callbackPromise;
        } catch (e) {
            throw e;
        } finally {
            clearInterval(statusCheckInterval);
        }

        if (result.status !== 'succeeded') {
            throw new Error(`Voiceprint generation failed with status: ${result.status}`);
        }

        return result.output.voiceprint;
    }

    private async processQueue() {
        if (this.activeDiarizations >= PYANNOTE_MAX_CONCURRENT_DIARIZATIONS || this.queue.length === 0) {
            return;
        }

        this.activeDiarizations++;
        const request = this.queue.shift()!;
        request.stopQueueListener();

        try {
            await request.scope.runInAsyncScope(async () => {
                console.log(`Processing diarization queue of length ${this.queue.length + 1}`);
                try {
                    request.resolve(await this.identifySegment(request.audioUrl, request.voiceprints));
                } catch (error) {
                    request.reject(error as Error);
                }
            });
        } finally {
            this.activeDiarizations--;
            this.processQueue();
        }
    }

    /**
     * Calls the pyannote API. A cancel of the current task ends the call at once.
     * A failed call throws an error that names the status, never the request headers.
     * Of the answer, it holds at most a short field (see PyannoteHttpError).
     */
    private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
        return withTimeoutAndCancel(PYANNOTE_REQUEST_TIMEOUT_MS, async (signal) => {
            const response = await fetch(`${baseUrl}${path}`, {
                method,
                headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal,
            });
            const text = await response.text();
            if (!response.ok) throw new PyannoteHttpError(response.status, response.statusText, text);
            return JSON.parse(text) as T;
        });
    }

    async getJobStatus(jobId: string): Promise<PyannoteResponse> {
        return this.request<PyannoteResponse>('GET', `/jobs/${jobId}`);
    }

    /**
     * Logs the job's status while its webhook is awaited. A finished job's status
     * holds its output (voiceprints, the diarization), so only the status word is logged.
     */
    private pollJobStatus(kind: string, jobId: string): NodeJS.Timeout {
        return setInterval(async () => {
            try {
                const status = await this.getJobStatus(jobId);
                console.log(`${kind} job ${jobId} status: ${status.status}`);
            } catch (error) {
                if (isCancellation(error)) return;
                console.error(`Error checking ${kind.toLowerCase()} job ${jobId} status: ${errorMessage(error)}`);
            }
        }, 20000);
    }

    private async identifySegment(audioUrl: string, voiceprints: Voiceprint[]): Promise<IdentifyResponse> {
        const { callbackPromise, url: webhookUrl } = await PyannoteDiarizer.callbackServer.getCallback<IdentifyResponse>({ timeoutMinutes: 30 });

        let response: PyannoteResponse;

        try {
            // Map personId to label for the API request
            const apiVoiceprints = voiceprints.map(vp => ({
                label: vp.personId,
                voiceprint: vp.voiceprint
            }));

            response = await this.request<PyannoteResponse>('POST', '/identify', {
                url: audioUrl,
                voiceprints: apiVoiceprints,
                webhook: webhookUrl,
                // Also return the non-overlapping timeline (exclusiveDiarization),
                // which pyannote recommends for reconciliation with STT output
                exclusive: true
            });
        } catch (error) {
            if (isCancellation(error)) throw error;
            throw new Error(`Failed to start identification job: ${errorMessage(error)}`, { cause: error });
        }

        const jobId = startedJobId('identification', response);
        console.log(`Awaiting identification callback for job ${jobId} (${response.status})`);

        const statusCheckInterval = this.pollJobStatus('Identification', jobId);

        let result: IdentifyResponse;
        try {
            result = await callbackPromise;
        } catch (e) {
            throw e;
        } finally {
            clearInterval(statusCheckInterval);
        }

        if (result.status !== 'succeeded') {
            throw new Error(`Identification job failed with status: ${result.status}`);
        }

        return result;
    }

    private combineDiarizations(segments: { start: number, diarization: Diarization, voiceprints: IdentifyResponse['output']['voiceprints'] }[]): DiarizeResult {
        console.log(`Combining ${segments.length} identifications`);

        // Process diarization entries
        const diarization = segments.flatMap(({ diarization, voiceprints, start }, segmentIndex) => {
            return diarization.map((d) => {
                // Find the voiceprint entry for this speaker
                const voiceprintEntry = voiceprints.find(vp => vp.speaker === d.speaker);

                // Check if we have a valid match with sufficient confidence
                // We don't use output.identification directly since Pyannote may return matches with low confidence.
                // Instead, we implement our own threshold check to ensure more reliable speaker identification.
                const hasValidMatch = this.hasValidMatch(voiceprintEntry);

                return {
                    start: d.start + start,
                    end: d.end + start,
                    // Use identified speaker only if confidence threshold is met, otherwise use diarization speaker
                    speaker: hasValidMatch ? voiceprintEntry!.match! : `SEG${segmentIndex + 1}:${d.speaker}`
                };
            });
        });

        // Process speaker information
        const speakers = segments.flatMap(({ voiceprints }, segmentIndex) => {
            return voiceprints.map(vp => {
                const hasValidMatch = this.hasValidMatch(vp);

                return {
                    speaker: hasValidMatch ? vp.speaker : `SEG${segmentIndex + 1}:${vp.speaker}`,
                    match: hasValidMatch ? vp.match : null,
                    // Store only top 3 confidence scores
                    confidence: Object.entries(vp.confidence)
                        .sort(([, a], [, b]) => b - a) // Sort by confidence score in descending order
                        .slice(0, 3) // Take the top 3 entries
                        .reduce((acc, [speaker, score]) => ({ ...acc, [speaker]: score }), {}) // Convert back to object
                };
            });
        });

        return {
            diarization,
            speakers
        };
    }

    private hasValidMatch(voiceprintEntry?: IdentifyResponse['output']['voiceprints'][number]): boolean {
        return isValidMatch(voiceprintEntry, PyannoteDiarizer.CONFIDENCE_THRESHOLD);
    }
}

import { TranscribeRequest, TranscribeResult, TranscriptWithSpeakerIdentification, DiarizeRequest, DiarizeResult, Diarization, DiarizationSpeaker, Transcript } from "../types.js";
import { applyDiarization } from "./applyDiarization.js";
import { diarize } from "./diarize.js";
import { downloadYTV, type DownloadArgs, type DownloadedMedia } from "./downloadYTV.js";
import { splitAudioDiarization } from "./splitAudioDiarization.js";
import { type SplitAudioArgs, type AudioSegment } from "./splitAudioDiarization.js";
import { transcribe } from "./transcribe.js";
import { type TranscribeArgs } from "./transcribe.js";
import { uploadToSpaces, overwriteSpacesObject } from "./uploadToSpaces.js";
import { type UploadFilesArgs } from "./uploadToSpaces.js";
import { createMuxAsset, deleteMuxAsset, type MuxResult } from "../lib/mux.js";
import { MAX_TRANSCRIPTION_SEGMENT_DURATION_SECONDS } from "../lib/ScribeTranscribe.js";
import { getLanguageConfig } from "../lib/language.js";
import _ from 'underscore';
import dotenv from "dotenv";

dotenv.config();

/**
 * onProgress doubles as the cancellation checkpoint: TaskManager may throw
 * TaskCancelledError from it. Never call it synchronously from inside an
 * EventEmitter/stream handler — a throw there is an uncaught exception.
 * Wrap forwarded callbacks in try/catch (see downloadYTV's yt-dlp progress).
 */
export type Task<Args, Ret> = (args: Args, onProgress: (stage: string, progressPercent: number) => void) => Promise<Ret>;

export type PipelineDeps = {
    downloadYTV: Task<DownloadArgs, DownloadedMedia>;
    uploadToSpaces: Task<UploadFilesArgs, string[]>;
    diarize: Task<Omit<DiarizeRequest, "callbackUrl">, DiarizeResult>;
    splitAudioDiarization: Task<SplitAudioArgs, AudioSegment[]>;
    transcribe: Task<TranscribeArgs, Transcript>;
    applyDiarization: Task<{ diarization: Diarization; speakers: DiarizationSpeaker[]; transcript: Transcript }, TranscriptWithSpeakerIdentification>;
    createMuxAsset: (videoUrl: string) => Promise<MuxResult>;
    deleteMuxAsset: (assetId: string) => Promise<void>;
    overwriteSpacesObject: (originalUrl: string, localFile: string) => Promise<string>;
};

export function createPipeline(deps: PipelineDeps): Task<Omit<TranscribeRequest, "callbackUrl">, TranscribeResult> {
    return async (request, onProgress) => {
        // Direct callers bypass the HTTP boundary; reject before media work.
        getLanguageConfig(request.cityLanguage);
        const createProgressHandler = (stage: string) => {
            return _.throttle((subStage: string, perc: number) => onProgress(`${stage}:${subStage}`, perc), 10000, { leading: true, trailing: false });
        };

        const { audioOnly, combined, source, mediaRewritten, cleanup } = await deps.downloadYTV(
            { url: request.youtubeUrl, normalizeLoudness: !request.fast },
            createProgressHandler("downloading-video"),
        );

        // Only upload video if it's not already on our own Spaces storage. When it IS on our
        // Spaces but downloadYTV rewrote the file (loudnorm, video start shift), overwrite the
        // original object in place so Mux (and the stored videoUrl) serve the rewritten file;
        // otherwise use the URL as-is.
        const isSpacesUrl = source.kind === 'spaces';
        const combinedVideoUploadPromise = isSpacesUrl
            ? (mediaRewritten
                ? deps.overwriteSpacesObject(request.youtubeUrl, combined).then((url) => [url])
                : Promise.resolve([request.youtubeUrl]))
            : deps.uploadToSpaces({
                files: [combined],
                spacesPath: "council-meeting-videos"
            }, () => { });

        // Start Mux asset creation early so it runs in parallel with diarization/transcription.
        // The playback ID is available immediately — Mux processes the video asynchronously.
        // Suppress unhandled rejection since we handle errors when we await later.
        const muxPromise = combinedVideoUploadPromise.then(async (urls) => {
            if (urls.length !== 1) throw new Error("Expected a single video URL");
            return request.skipMux === true ? null : deps.createMuxAsset(urls[0]);
        });
        muxPromise.catch(() => {});

        try {
            const { audioUrl, diarization, speakers } = await deps.uploadToSpaces({
                files: [audioOnly],
                spacesPath: "audio"
            }, () => { }).then(async (urls) => {
                const audioUrl = urls[0];
                console.log(`Diarizing url ${audioUrl}`);
                const { diarization, speakers } = await deps.diarize({ audioUrl, voiceprints: request.voiceprints }, createProgressHandler("diarizing"));
                return { audioUrl, diarization, speakers };
            });

            console.log("Uploaded audio to spaces and diarized");

            const transcript =
                await deps.splitAudioDiarization({ file: audioOnly, maxDuration: MAX_TRANSCRIPTION_SEGMENT_DURATION_SECONDS, diarization }, createProgressHandler("segmenting-video"))
                    .then(async (audioSegments) => {
                        const audioUrls = await deps.uploadToSpaces({
                            files: audioSegments.map((segment) => segment.path),
                            spacesPath: "audio"
                        }, createProgressHandler("uploading-audio"));

                        const segments = audioSegments.map((segment, index) => ({
                            url: audioUrls[index],
                            start: segment.startTime
                        }));

                        return deps.transcribe({
                            segments,
                            language: request.cityLanguage
                        }, createProgressHandler("transcribing"));
                    });

            console.log("Split audio and transcribed");

            const diarizedTranscript: TranscriptWithSpeakerIdentification = await deps.applyDiarization({ diarization, speakers, transcript }, createProgressHandler("diarizing-transcript"));

            console.log("Applied diarization");

            const combinedVideoUrls = await combinedVideoUploadPromise; // wait for video upload or get Spaces URL
            if (combinedVideoUrls.length !== 1) {
                throw new Error("Expected a single video URL");
            }
            let videoUrl = combinedVideoUrls[0];

            console.log(isSpacesUrl ? "Using existing Spaces video URL" : "Uploaded combined video");
            onProgress("finished", 100); //lfgggg

            console.log("All done");

            const muxResult = await muxPromise;

            return {
                videoUrl,
                audioUrl,
                muxPlaybackId: muxResult?.playbackId ?? null,
                muxAssetId: muxResult?.assetId ?? null,
                transcript: diarizedTranscript,
                source,
            };
        } catch (error) {
            // Clean up the Mux asset if the pipeline fails — don't leave orphaned assets
            try {
                const muxResult = await muxPromise;
                if (muxResult) {
                    console.warn(`Pipeline failed, deleting Mux asset ${muxResult.assetId}`);
                    await deps.deleteMuxAsset(muxResult.assetId);
                }
            } catch {
                // Mux creation itself may have failed, or deletion failed — nothing to clean up
            }
            throw error;
        } finally {
            // A failed audio branch can finish before the parallel video upload.
            // Keep its input alive until the upload has settled too.
            await Promise.allSettled([combinedVideoUploadPromise, muxPromise]);
            try { cleanup?.(); }
            catch (err) { console.warn('Could not clean up task-local media:', err); }
        }
    };
}

// Default pipeline with real implementations (preserves all existing call sites)
export const pipeline = createPipeline({
    downloadYTV,
    uploadToSpaces,
    diarize,
    splitAudioDiarization,
    transcribe,
    applyDiarization,
    createMuxAsset,
    deleteMuxAsset,
    overwriteSpacesObject,
});

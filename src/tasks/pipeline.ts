import { TranscribeRequest, TranscribeResult, TranscriptWithSpeakerIdentification, DiarizeRequest, DiarizeResult, Diarization, DiarizationSpeaker, Transcript } from "../types.js";
import { applyDiarization } from "./applyDiarization.js";
import { diarize } from "./diarize.js";
import { downloadYTV, type DownloadArgs, type DownloadedMedia, type MediaRunStep } from "./downloadYTV.js";
import { splitAudioDiarization } from "./splitAudioDiarization.js";
import { type SplitAudioArgs, type AudioSegment } from "./splitAudioDiarization.js";
import { transcribe } from "./transcribe.js";
import { type TranscribeArgs } from "./transcribe.js";
import { uploadToSpaces, overwriteSpacesObject } from "./uploadToSpaces.js";
import { type UploadFilesArgs } from "./uploadToSpaces.js";
import { createMuxAsset, deleteMuxAsset, type MuxResult } from "../lib/mux.js";
import { MAX_TRANSCRIPTION_SEGMENT_DURATION_SECONDS } from "../lib/ScribeTranscribe.js";
import { throwIfCancelled } from "../lib/taskControl.js";
import { getLanguageConfig } from "../lib/language.js";
import { defineTask, type Count, type DefinedTask } from "./defineTask.js";
import dotenv from "dotenv";

dotenv.config();

/** What TaskManager runs. A task of the server is made with `defineTask`, which calls onProgress for it. */
export type Task<Args, Ret> = (args: Args, onProgress: (stage: string, progressPercent: number) => void) => Promise<Ret>;

export type PipelineDeps = {
    downloadYTV: (args: DownloadArgs, step: MediaRunStep) => Promise<DownloadedMedia>;
    uploadToSpaces: (args: UploadFilesArgs) => Promise<string[]>;
    diarize: (args: Omit<DiarizeRequest, "callbackUrl">) => Promise<DiarizeResult>;
    splitAudioDiarization: (args: SplitAudioArgs) => Promise<AudioSegment[]>;
    transcribe: (args: TranscribeArgs, count: Count) => Promise<Transcript>;
    applyDiarization: (args: { diarization: Diarization; speakers: DiarizationSpeaker[]; transcript: Transcript }) => Promise<TranscriptWithSpeakerIdentification>;
    createMuxAsset: (videoUrl: string) => Promise<MuxResult>;
    deleteMuxAsset: (assetId: string) => Promise<void>;
    overwriteSpacesObject: (originalUrl: string, localFile: string) => Promise<string>;
};

export function createPipeline(deps: PipelineDeps): DefinedTask<Omit<TranscribeRequest, "callbackUrl">, TranscribeResult> {
    return defineTask({
        wait: { label: 'Wait for the video source' },
        download: { label: 'Download video' },
        prepare: { label: 'Prepare audio' },
        diarize: { label: 'Identify speakers' },
        split: { label: 'Split audio' },
        transcribe: { label: 'Transcribe', unit: 'segments' },
        match: { label: 'Match speakers to text' },
        upload: { label: 'Upload video' },
    }, async (request: Omit<TranscribeRequest, "callbackUrl">, step) => {
        // Direct callers bypass the HTTP boundary; reject before media work.
        getLanguageConfig(request.cityLanguage);

        const { audioOnly, combined, source, mediaRewritten, cleanup } = await deps.downloadYTV(
            { url: request.youtubeUrl, normalizeLoudness: !request.fast },
            step,
        );

        // Only upload video if it's not already on our own Spaces storage. When it IS on our
        // Spaces but downloadYTV rewrote the file (loudnorm, video start shift), overwrite the
        // original object in place so Mux (and the stored videoUrl) serve the rewritten file;
        // otherwise use the URL as-is.
        const isSpacesUrl = source.kind === 'spaces';
        const uploadVideo = async (): Promise<string> => {
            if (isSpacesUrl) {
                return mediaRewritten ? deps.overwriteSpacesObject(request.youtubeUrl, combined) : request.youtubeUrl;
            }
            const urls = await deps.uploadToSpaces({ files: [combined], spacesPath: "council-meeting-videos" });
            if (urls.length !== 1) throw new Error("Expected a single video URL");
            return urls[0];
        };
        const publishVideo = async () => {
            const videoUrl = await uploadVideo();
            return { videoUrl, mux: request.skipMux === true ? null : await deps.createMuxAsset(videoUrl) };
        };

        // Started early so it runs in parallel with diarization/transcription. The playback ID is
        // available immediately — Mux processes the video asynchronously.
        const nothingToPublish = isSpacesUrl && !mediaRewritten && request.skipMux === true;
        const videoPromise = nothingToPublish ? publishVideo() : step('upload', publishVideo);

        try {
            const [audioUrl] = await step('prepare', () => deps.uploadToSpaces({
                files: [audioOnly],
                spacesPath: "audio"
            }));
            console.log(`Diarizing url ${audioUrl}`);
            const { diarization, speakers } = await step('diarize', () => deps.diarize({ audioUrl, voiceprints: request.voiceprints }));

            console.log("Uploaded audio to spaces and diarized");

            const segments = await step('split', async () => {
                const audioSegments = await deps.splitAudioDiarization({ file: audioOnly, maxDuration: MAX_TRANSCRIPTION_SEGMENT_DURATION_SECONDS, diarization });
                const audioUrls = await deps.uploadToSpaces({
                    files: audioSegments.map((segment) => segment.path),
                    spacesPath: "audio"
                });
                return audioSegments.map((segment, index) => ({
                    url: audioUrls[index],
                    start: segment.startTime
                }));
            });

            const transcript = await step('transcribe', count => deps.transcribe({
                segments,
                language: request.cityLanguage
            }, count));

            console.log("Split audio and transcribed");

            const diarizedTranscript: TranscriptWithSpeakerIdentification = await step('match', () => deps.applyDiarization({ diarization, speakers, transcript }));

            console.log("Applied diarization");

            const { videoUrl, mux } = await videoPromise;
            console.log(isSpacesUrl ? "Using existing Spaces video URL" : "Uploaded combined video");
            console.log("All done");

            // Seen here and not only at the end of the task, because the cleanup below deletes the asset.
            throwIfCancelled();

            return {
                videoUrl,
                audioUrl,
                muxPlaybackId: mux?.playbackId ?? null,
                muxAssetId: mux?.assetId ?? null,
                transcript: diarizedTranscript,
                source,
            };
        } catch (error) {
            // Clean up the Mux asset if the pipeline fails — don't leave orphaned assets
            try {
                const { mux } = await videoPromise;
                if (mux) {
                    console.warn(`Pipeline failed, deleting Mux asset ${mux.assetId}`);
                    await deps.deleteMuxAsset(mux.assetId);
                }
            } catch {
                // Mux creation itself may have failed, or deletion failed — nothing to clean up
            }
            throw error;
        } finally {
            // A failed audio branch can finish before the parallel video upload.
            // Keep its input alive until the upload has settled too.
            await Promise.allSettled([videoPromise]);
            try { cleanup?.(); }
            catch (err) { console.warn('Could not clean up task-local media:', err); }
        }
    });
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

import { describe, it, expect, vi } from "vitest";
import { createPipeline, type PipelineDeps } from "./pipeline.js";
import { configureSinks, runWithTelemetry } from "../lib/telemetry/telemetry.js";
import type { PhaseInfo } from "../lib/telemetry/context.js";
import { newTaskControl, runWithTaskControl } from "../lib/taskControl.js";
import type { Transcript, TranscriptWithSpeakerIdentification, DiarizationSpeaker } from "../types.js";

const fakeDiarization = [{ start: 0, end: 10, speaker: "SPEAKER_00" }];
const fakeSpeakers: DiarizationSpeaker[] = [{ speaker: "SPEAKER_00", match: null, confidence: {} }];
const fakeTranscript: Transcript = {
    metadata: { audio_duration: 100, number_of_distinct_channels: 1, billing_time: 100, transcription_time: 10 },
    transcription: { languages: ["en"], full_transcript: "hello world", utterances: [] },
};
const fakeDiarizedTranscript: TranscriptWithSpeakerIdentification = {
    ...fakeTranscript,
    transcription: {
        ...fakeTranscript.transcription,
        speakers: [],
        utterances: [],
    },
};

function createStubDeps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
    return {
        downloadYTV: vi.fn(async () => ({
            audioOnly: "/tmp/audio.wav",
            combined: "/tmp/combined.mp4",
            source: { kind: "yt-dlp" as const, extractor: "Youtube" },
            mediaRewritten: false,
        })),
        uploadToSpaces: vi.fn(async ({ files, spacesPath }) => {
            if (spacesPath === "audio") return (files as string[]).map((_f: string, i: number) => `https://cdn.example.com/audio-${i}.wav`);
            if (spacesPath === "council-meeting-videos") return ["https://cdn.example.com/video.mp4"];
            return (files as string[]).map((_f: string, i: number) => `https://cdn.example.com/file-${i}`);
        }),
        diarize: vi.fn(async () => ({
            diarization: fakeDiarization,
            speakers: fakeSpeakers,
        })),
        splitAudioDiarization: vi.fn(async () => [
            { path: "/tmp/seg0.wav", startTime: 0 },
            { path: "/tmp/seg1.wav", startTime: 3600 },
        ]),
        transcribe: vi.fn(async () => fakeTranscript),
        applyDiarization: vi.fn(async () => fakeDiarizedTranscript),
        createMuxAsset: vi.fn(async () => ({ playbackId: "mux-playback-id-123", assetId: "mux-asset-id-456" })),
        deleteMuxAsset: vi.fn(async () => {}),
        overwriteSpacesObject: vi.fn(async (originalUrl: string) => originalUrl),
        ...overrides,
    };
}

const baseRequest = {
    youtubeUrl: "https://youtube.com/watch?v=abc",
    cityLanguage: "el" as const,
};

describe("createPipeline", () => {
    it.each([false, true])("cleanup failure preserves the task outcome (audio failure=%s)", async (failAudio) => {
        const deps = createStubDeps();
        const download = deps.downloadYTV;
        deps.downloadYTV = async (...args) => ({ ...await download(...args), cleanup: () => { throw new Error('cleanup failed'); } });
        if (failAudio) deps.diarize = async () => { throw new Error('audio failed'); };
        const result = createPipeline(deps)(baseRequest, vi.fn());
        if (failAudio) await expect(result).rejects.toThrow('audio failed');
        else await expect(result).resolves.toHaveProperty('transcript');
    });

    it.each([false, true])("keeps task-local files until parallel consumers finish (audio failure=%s)", async (failAudio) => {
        let finishVideo!: () => void;
        const videoPending = new Promise<void>(resolve => { finishVideo = resolve; });
        let audioReached!: () => void;
        const audioStarted = new Promise<void>(resolve => { audioReached = resolve; });
        const cleanup = vi.fn();
        const deps = createStubDeps();
        const download = deps.downloadYTV;
        deps.downloadYTV = async (...args) => ({ ...await download(...args), cleanup });
        const upload = deps.uploadToSpaces;
        deps.uploadToSpaces = async (args) => {
            if (args.spacesPath === 'council-meeting-videos') await videoPending;
            expect(cleanup).not.toHaveBeenCalled();
            return upload(args);
        };
        const diarize = deps.diarize;
        deps.diarize = async (...args) => {
            audioReached();
            if (failAudio) throw new Error('audio failed');
            return diarize(...args);
        };
        const transcribe = deps.transcribe;
        deps.transcribe = async (...args) => {
            expect(cleanup).not.toHaveBeenCalled();
            return transcribe(...args);
        };
        const result = createPipeline(deps)(baseRequest, vi.fn());
        const checked = failAudio ? expect(result).rejects.toThrow('audio failed') : expect(result).resolves.toHaveProperty('transcript');
        await audioStarted;
        expect(cleanup).not.toHaveBeenCalled();
        finishVideo();
        await checked;
        expect(cleanup).toHaveBeenCalledOnce();
    });

    it("preserves recordings without creating an asset when skipMux is true", async () => {
        const deps = createStubDeps();
        const result = await createPipeline(deps)({ ...baseRequest, skipMux: true }, vi.fn());
        expect(deps.createMuxAsset).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            videoUrl: "https://cdn.example.com/video.mp4",
            audioUrl: "https://cdn.example.com/audio-0.wav",
            muxPlaybackId: null,
            muxAssetId: null,
        });
    });

    it("happy path — returns correct shape and calls tasks in order", async () => {
        const deps = createStubDeps();
        const pipeline = createPipeline(deps);
        const onProgress = vi.fn();

        const result = await pipeline(baseRequest, onProgress);

        expect(result).toEqual({
            videoUrl: "https://cdn.example.com/video.mp4",
            audioUrl: "https://cdn.example.com/audio-0.wav",
            muxPlaybackId: "mux-playback-id-123",
            muxAssetId: "mux-asset-id-456",
            transcript: fakeDiarizedTranscript,
            source: { kind: "yt-dlp", extractor: "Youtube" },
        });

        // All deps called
        expect(deps.downloadYTV).toHaveBeenCalledOnce();
        expect(deps.diarize).toHaveBeenCalledOnce();
        expect(deps.splitAudioDiarization).toHaveBeenCalledOnce();
        expect(deps.transcribe).toHaveBeenCalledOnce();
        expect(deps.applyDiarization).toHaveBeenCalledOnce();
        expect(deps.createMuxAsset).toHaveBeenCalledOnce();
        // uploadToSpaces called 3 times: audio, video, audio segments
        expect(deps.uploadToSpaces).toHaveBeenCalledTimes(3);
    });

    it("a fast request skips loudness normalization, any other request normalizes", async () => {
        const deps = createStubDeps();
        const pipeline = createPipeline(deps);

        await pipeline({ ...baseRequest, fast: true }, vi.fn());
        expect(deps.downloadYTV).toHaveBeenLastCalledWith(
            { url: baseRequest.youtubeUrl, normalizeLoudness: false }, expect.any(Function));

        await pipeline(baseRequest, vi.fn());
        expect(deps.downloadYTV).toHaveBeenLastCalledWith(
            { url: baseRequest.youtubeUrl, normalizeLoudness: true }, expect.any(Function));
    });

    it("Spaces URL skip — uploadToSpaces is NOT called for video", async () => {
        const deps = createStubDeps({
            downloadYTV: vi.fn(async () => ({
                audioOnly: "/tmp/audio.wav",
                combined: "/tmp/combined.mp4",
                source: { kind: "spaces" as const },
                mediaRewritten: false,
            })),
        });
        const pipeline = createPipeline(deps);
        const onProgress = vi.fn();

        const result = await pipeline(baseRequest, onProgress);

        // Video URL should be the original request URL
        expect(result.videoUrl).toBe(baseRequest.youtubeUrl);

        // uploadToSpaces called only 2 times (audio upload + audio segments), NOT for video
        expect(deps.uploadToSpaces).toHaveBeenCalledTimes(2);
        const calls = vi.mocked(deps.uploadToSpaces).mock.calls;
        const spacePaths = calls.map((c) => c[0].spacesPath);
        expect(spacePaths).not.toContain("council-meeting-videos");
    });

    it("Spaces URL + rewritten file — overwrites the original object, Mux uses the overwrite's returned URL", async () => {
        const OVERWRITTEN = "https://spaces.example.com/uploads/combined.mp4?after=rewrite";
        const deps = createStubDeps({
            downloadYTV: vi.fn(async () => ({
                audioOnly: "/tmp/audio.wav",
                combined: "/tmp/combined.mp4",
                source: { kind: "spaces" as const },
                mediaRewritten: true,
            })),
            overwriteSpacesObject: vi.fn(async () => OVERWRITTEN),
        });
        const pipeline = createPipeline(deps);

        const result = await pipeline(baseRequest, vi.fn());

        expect(deps.overwriteSpacesObject).toHaveBeenCalledWith(baseRequest.youtubeUrl, "/tmp/combined.mp4");
        // Mux and the stored videoUrl must use the value RETURNED by overwriteSpacesObject,
        // not the input request URL — a distinct sentinel locks that data-flow.
        expect(deps.createMuxAsset).toHaveBeenCalledWith(OVERWRITTEN);
        expect(result.videoUrl).toBe(OVERWRITTEN);
        const spacePaths = vi.mocked(deps.uploadToSpaces).mock.calls.map((c) => c[0].spacesPath);
        expect(spacePaths).not.toContain("council-meeting-videos");
    });

    it("Spaces URL + file not rewritten — no overwrite, Mux uses the original URL", async () => {
        const deps = createStubDeps({
            downloadYTV: vi.fn(async () => ({
                audioOnly: "/tmp/audio.wav",
                combined: "/tmp/combined.mp4",
                source: { kind: "spaces" as const },
                mediaRewritten: false,
            })),
        });
        const pipeline = createPipeline(deps);

        const result = await pipeline(baseRequest, vi.fn());

        expect(deps.overwriteSpacesObject).not.toHaveBeenCalled();
        expect(deps.createMuxAsset).toHaveBeenCalledWith(baseRequest.youtubeUrl);
        expect(result.videoUrl).toBe(baseRequest.youtubeUrl);
    });

    it("steps — the parallel video upload shows only once nothing before it runs", async () => {
        vi.useFakeTimers();
        try {
            const after = <T,>(ms: number, value: T) => new Promise<T>(resolve => { setTimeout(resolve, ms, value); });
            const deps = createStubDeps({
                downloadYTV: async (_args, step) => {
                    const media = { audioOnly: "/tmp/audio.wav", combined: "/tmp/combined.mp4", source: { kind: "yt-dlp" as const }, mediaRewritten: false };
                    await step('download', async count => { count(43, 100); await after(20_000, null); });
                    await step('wait', () => after(20_000, null));
                    await step('download', () => after(20_000, null));
                    return step('prepare', () => after(20_000, media));
                },
                uploadToSpaces: async ({ files, spacesPath }) => after(spacesPath === "audio" ? 10 : 600_000, [files].flat().map(f => `https://cdn.example.com${f}`)),
                diarize: () => after(20_000, { diarization: fakeDiarization, speakers: fakeSpeakers }),
                splitAudioDiarization: () => after(20_000, [{ path: "/seg0.wav", startTime: 0 }]),
                transcribe: async (_args, count) => { count(1, 2); return after(20_000, fakeTranscript); },
                applyDiarization: () => after(20_000, fakeDiarizedTranscript),
            });
            const onProgress = vi.fn();
            const done = createPipeline(deps)(baseRequest, onProgress);
            await vi.runAllTimersAsync();
            await done;

            expect(onProgress.mock.calls.map(([stage, percent]) => `${stage} | ${percent}%`)).toEqual([
                "Step 2 of 8: Download video | 43%",
                "Step 1 of 8: Wait for the video source | 0%",
                "Step 2 of 8: Download video | 0%",
                "Step 3 of 8: Prepare audio | 0%",
                "Step 4 of 8: Identify speakers | 0%",
                "Step 5 of 8: Split audio | 0%",
                "Step 6 of 8: Transcribe (1 of 2 segments) | 50%",
                "Step 7 of 8: Match speakers to text | 0%",
                "Step 8 of 8: Upload video | 0%",
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    describe("the step that makes the Mux asset", () => {
        const after = <T,>(ms: number, value: T) => new Promise<T>(resolve => { setTimeout(resolve, ms, value); });
        /** Runs a transcription, and gives the seconds of each recorded "Upload video". */
        const uploads = async (kind: "spaces" | "yt-dlp", createMuxAsset: PipelineDeps["createMuxAsset"], request = {}) => {
            vi.useFakeTimers();
            const ended: PhaseInfo[] = [];
            configureSinks([{ name: "test", onPhaseEnd: (_run, phase) => { ended.push({ ...phase }); } }]);
            try {
                const deps = createStubDeps({
                    downloadYTV: async () => ({ audioOnly: "/tmp/audio.wav", combined: "/tmp/combined.mp4", source: { kind } as never, mediaRewritten: false }),
                    createMuxAsset,
                });
                const run = { taskType: "transcribe", taskVersion: 1, taskId: "t1", env: "development" as const };
                const done = runWithTelemetry(run, () => createPipeline(deps)({ ...baseRequest, ...request }, vi.fn())).catch(() => { });
                await vi.runAllTimersAsync();
                await done;
            } finally {
                configureSinks(null);
                vi.useRealTimers();
            }
            return ended.filter(p => p.name === "Upload video").map(p => (Date.parse(p.endedAt!) - Date.parse(p.startedAt)) / 1000);
        };

        it.each(["yt-dlp", "spaces"] as const)("lasts until Mux answers (%s)", async (kind) => {
            expect(await uploads(kind, () => after(30_000, { playbackId: "p", assetId: "a" }))).toEqual([30]);
        });

        it.each(["yt-dlp", "spaces"] as const)("is recorded when Mux fails (%s)", async (kind) => {
            expect(await uploads(kind, async () => { await after(30_000, null); throw new Error("Mux is down"); })).toEqual([30]);
        });

        it("does not run for a recording that is used as it is and gets no asset", async () => {
            expect(await uploads("spaces", vi.fn(), { skipMux: true })).toEqual([]);
        });
    });

    it("error propagation — when a task throws, the pipeline rejects", async () => {
        const error = new Error("diarization failed");
        const deps = createStubDeps({
            diarize: vi.fn(async () => { throw error; }),
        });
        const pipeline = createPipeline(deps);

        await expect(pipeline(baseRequest, vi.fn())).rejects.toThrow("diarization failed");
    });

    it("data flow — audioUrl from upload flows into diarize", async () => {
        const deps = createStubDeps();
        const pipeline = createPipeline(deps);

        await pipeline(baseRequest, vi.fn());

        // diarize should receive the audioUrl returned by uploadToSpaces
        expect(deps.diarize).toHaveBeenCalledWith(
            expect.objectContaining({ audioUrl: "https://cdn.example.com/audio-0.wav" }),
        );
    });

    it("Mux cleanup — deletes Mux asset when pipeline fails", async () => {
        const deps = createStubDeps({
            diarize: vi.fn(async () => { throw new Error("diarization failed"); }),
        });
        const pipeline = createPipeline(deps);

        await expect(pipeline(baseRequest, vi.fn())).rejects.toThrow("diarization failed");

        // Mux asset was created (runs in parallel) and should be cleaned up
        expect(deps.createMuxAsset).toHaveBeenCalledOnce();
        expect(deps.deleteMuxAsset).toHaveBeenCalledWith("mux-asset-id-456");
    });

    it("Mux cleanup — deletes the asset of a run that is cancelled in its last step", async () => {
        const control = newTaskControl("t1");
        const deps = createStubDeps({
            applyDiarization: vi.fn(async () => { control.cancel.abort(); return fakeDiarizedTranscript; }),
        });

        await expect(runWithTaskControl(control, () => createPipeline(deps)(baseRequest, vi.fn()))).rejects.toThrow("Task t1 cancelled");
        expect(deps.deleteMuxAsset).toHaveBeenCalledWith("mux-asset-id-456");
    });

    it("Mux cleanup — no crash when Mux creation itself failed", async () => {
        const deps = createStubDeps({
            createMuxAsset: vi.fn(async () => { throw new Error("Mux asset creation failed"); }),
            diarize: vi.fn(async () => { throw new Error("diarization failed"); }),
        });
        const pipeline = createPipeline(deps);

        // Pipeline rejects with the original error, not a Mux cleanup error
        await expect(pipeline(baseRequest, vi.fn())).rejects.toThrow("diarization failed");
        expect(deps.deleteMuxAsset).not.toHaveBeenCalled();
    });

    it("data flow — createMuxAsset receives the uploaded video URL", async () => {
        const deps = createStubDeps();
        const pipeline = createPipeline(deps);

        await pipeline(baseRequest, vi.fn());

        expect(deps.createMuxAsset).toHaveBeenCalledWith("https://cdn.example.com/video.mp4");
    });

    it("data flow — split audio segments are uploaded and passed to transcribe", async () => {
        const deps = createStubDeps();
        const pipeline = createPipeline(deps);

        await pipeline(baseRequest, vi.fn());

        // splitAudioDiarization receives the audioOnly file path and diarization
        expect(deps.splitAudioDiarization).toHaveBeenCalledWith(
            expect.objectContaining({ file: "/tmp/audio.wav", diarization: fakeDiarization }),
        );

        // transcribe receives segments with URLs from uploadToSpaces — one per segment
        const transcribeArgs = vi.mocked(deps.transcribe).mock.calls[0][0];
        expect(transcribeArgs.segments).toHaveLength(2);
        expect(transcribeArgs.segments).toEqual([
            { url: "https://cdn.example.com/audio-0.wav", start: 0 },
            { url: "https://cdn.example.com/audio-1.wav", start: 3600 },
        ]);
    });
});


describe("pipeline language boundary", () => {
    it("accepts an omitted language from legacy clients", async () => {
        const deps = createStubDeps();
        const request = { ...baseRequest };
        // The current type requires language, but older runtime requests omit it.
        Reflect.deleteProperty(request, 'cityLanguage');
        await createPipeline(deps)(request, vi.fn());
        expect(deps.transcribe).toHaveBeenCalledWith(expect.objectContaining({ language: undefined }), expect.any(Function));
    });

    it.each(["xx", "not_a_language", "", "und", "mul", "zxx"])("rejects %s before calling any dependency", async (cityLanguage) => {
        const deps = createStubDeps();
        const onProgress = vi.fn();
        await expect(createPipeline(deps)({ ...baseRequest, cityLanguage }, onProgress)).rejects.toThrow(RangeError);
        for (const dependency of Object.values(deps)) expect(dependency).not.toHaveBeenCalled();
        expect(onProgress).not.toHaveBeenCalled();
    });

    it.each(["bos", "pt-BR", "sr-Latn"])("preserves accepted or omitted language %s", async (cityLanguage) => {
        const deps = createStubDeps();
        await createPipeline(deps)({ ...baseRequest, cityLanguage }, vi.fn());
        expect(deps.transcribe).toHaveBeenCalledWith(expect.objectContaining({ language: cityLanguage }), expect.any(Function));
    });
});

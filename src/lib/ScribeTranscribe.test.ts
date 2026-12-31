import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { scribeWordsToUtterances, scribeResponseToTranscript, ScribeTranscriber, type ScribeWord, type ScribeResponse } from "./ScribeTranscribe.js";
import { getRunState, runWithRunState } from "./telemetry/context.js";
import { applyDiarization } from "../tasks/applyDiarization.js";
import { transcribe, type TranscribeArgs } from "../tasks/transcribe.js";
import { listenerWarnings, startHangingApi, startTask } from "./cancelFixtures.js";
import { newTaskControl, runWithTaskControl } from "./taskControl.js";
import type { DiarizationSpeaker, Transcript } from "../types.js";

// Scribe is called through undici's own fetch. A test that sets `url` receives the requests there.
const scribeApi = vi.hoisted(() => ({ url: undefined as string | undefined }));
vi.mock("undici", async (importOriginal) => {
    const undici = await importOriginal<typeof import("undici")>();
    const fetch: typeof undici.fetch = (_url, init) => {
        if (!scribeApi.url) throw new Error("no Scribe request expected");
        return undici.fetch(scribeApi.url, init);
    };
    return { ...undici, fetch };
});

// The module reads its limit when it loads; a value in the shell or in .env must not change the queue test.
const SCRIBE_LIMIT = vi.hoisted(() => {
    process.env.SCRIBE_MAX_CONCURRENT_TRANSCRIPTIONS = "2";
    return 2;
});

// Builds a Scribe word stream from [text, start, end] tuples, with spacing entries between words
function scribeWords(words: [string, number, number][]): ScribeWord[] {
    return words.flatMap(([text, start, end], i): ScribeWord[] => {
        const word: ScribeWord = { text, type: "word", start, end, logprob: 0 };
        return i === 0 ? [word] : [{ text: " ", type: "spacing", start, end: start }, word];
    });
}

describe("scribeWordsToUtterances", () => {
    it("splits at sentence-final punctuation, including the Greek question mark", () => {
        const words = scribeWords([
            ["Καλημέρα", 0, 0.5],
            ["σας.", 0.6, 1.0],
            ["Υπάρχει", 1.1, 1.5],
            ["απαρτία;", 1.6, 2.0],
            ["Ναι", 2.1, 2.3],
        ]);

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances.map(u => u.text)).toEqual(["Καλημέρα σας.", "Υπάρχει απαρτία;", "Ναι"]);
        expect(utterances[0]).toMatchObject({ start: 0, end: 1.0 });
        expect(utterances[1]).toMatchObject({ start: 1.1, end: 2.0 });
    });

    it("does not split at abbreviations or dotted acronyms", () => {
        const words = scribeWords([
            ["Ο", 0, 0.1],
            ["κ.", 0.2, 0.4],
            ["Δημάκης", 0.5, 1.0],
            ["της", 1.1, 1.3],
            ["Κ.Κ.Ε.", 1.4, 2.0],
            ["ψήφισε.", 2.1, 2.6],
        ]);

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances.map(u => u.text)).toEqual(["Ο κ. Δημάκης της Κ.Κ.Ε. ψήφισε."]);
    });

    it("does not split at a trail-off ellipsis when the speaker continues", () => {
        const words = scribeWords([
            ["Θέλω", 0, 0.3],
            ["να", 0.4, 0.5],
            ["τονίσω…", 0.6, 1.2],
            ["ότι", 1.4, 1.6],
            ["διαφωνώ.", 1.7, 2.3],
        ]);

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances.map(u => u.text)).toEqual(["Θέλω να τονίσω… ότι διαφωνώ."]);
    });

    it("splits at pauses longer than the threshold", () => {
        const words = scribeWords([
            ["πρώτο", 0, 0.5],
            ["κομμάτι", 0.6, 1.0],
            ["δεύτερο", 3.0, 3.5], // 2s pause before this word
            ["κομμάτι", 3.6, 4.0],
        ]);

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances.map(u => u.text)).toEqual(["πρώτο κομμάτι", "δεύτερο κομμάτι"]);
    });

    it("splits long monologues at the max utterance duration", () => {
        // 50 words over 50 seconds with no punctuation or pauses
        const words = scribeWords(
            Array.from({ length: 50 }, (_, i): [string, number, number] => [`λέξη${i}`, i, i + 0.9])
        );

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances.length).toBeGreaterThan(1);
        for (const utterance of utterances) {
            expect(utterance.end - utterance.start).toBeLessThanOrEqual(31);
        }
        // No words lost
        expect(utterances.flatMap(u => u.words)).toHaveLength(50);
    });

    it("skips audio events and preserves word timestamps and confidence", () => {
        const words: ScribeWord[] = [
            { text: "(γέλια)", type: "audio_event", start: 0, end: 0.4 },
            { text: "γεια", type: "word", start: 0.5, end: 0.9, logprob: -0.5 },
        ];

        const utterances = scribeWordsToUtterances(words, "el");

        expect(utterances).toHaveLength(1);
        expect(utterances[0].words).toEqual([
            { word: "γεια", start: 0.5, end: 0.9, confidence: Math.exp(-0.5) },
        ]);
        expect(utterances[0].confidence).toBeCloseTo(Math.exp(-0.5));
    });

    it("computes mean, min, and total confidence from word logprobs", () => {
        const words: ScribeWord[] = [
            { text: "μία", type: "word", start: 0, end: 0.4, logprob: 0 },
            { text: " ", type: "spacing" },
            { text: "δύσκολη", type: "word", start: 0.5, end: 0.9, logprob: -0.7 },
            { text: " ", type: "spacing" },
            { text: "λέξη", type: "word", start: 1.0, end: 1.4, logprob: -0.1 },
        ];

        const [utterance] = scribeWordsToUtterances(words, "el");

        const confidences = [1, Math.exp(-0.7), Math.exp(-0.1)];
        expect(utterance.confidence).toBeCloseTo(confidences.reduce((a, c) => a + c, 0) / 3);
        expect(utterance.minWordConfidence).toBeCloseTo(Math.exp(-0.7));
        expect(utterance.totalConfidence).toBeCloseTo(Math.exp(-0.7 - 0.1));
    });

    it("treats words with missing logprobs as fully confident", () => {
        const words: ScribeWord[] = [
            { text: "χωρίς", type: "word", start: 0, end: 0.4, logprob: null },
            { text: " ", type: "spacing" },
            { text: "logprob", type: "word", start: 0.5, end: 0.9 },
        ];

        const [utterance] = scribeWordsToUtterances(words, "el");

        expect(utterance.confidence).toBe(1);
        expect(utterance.minWordConfidence).toBe(1);
        expect(utterance.totalConfidence).toBe(1);
    });

    it("returns no utterances for an empty word stream", () => {
        expect(scribeWordsToUtterances([], "el")).toEqual([]);
    });
});

describe("scribeResponseToTranscript", () => {
    const response: ScribeResponse = {
        language_code: "ell",
        language_probability: 0.99,
        text: "Καλημέρα σας.",
        words: scribeWords([
            ["Καλημέρα", 0, 0.5],
            ["σας.", 0.6, 1.0],
        ]),
        audio_duration_secs: 1.2,
    };

    it("maps a Scribe response into the Transcript shape consumers expect", () => {
        const transcript = scribeResponseToTranscript(response, 35);

        expect(transcript.metadata).toEqual({
            audio_duration: 1.2,
            number_of_distinct_channels: 1,
            billing_time: 1.2,
            transcription_time: 35,
        });
        expect(transcript.transcription.languages).toEqual(["el"]);
        expect(transcript.transcription.full_transcript).toBe("Καλημέρα σας.");
        expect(transcript.transcription.utterances).toHaveLength(1);
    });

    it("normalizes the French ISO-639-3 code 'fra' to 'fr'", () => {
        const frResponse: ScribeResponse = {
            language_code: "fra",
            language_probability: 0.99,
            text: "Bonjour.",
            words: scribeWords([["Bonjour.", 0, 0.5]]),
            audio_duration_secs: 0.6,
        };
        const transcript = scribeResponseToTranscript(frResponse, 10);
        expect(transcript.transcription.languages).toEqual(["fr"]);
    });

    it("normalizes known provider language codes, including languages without custom wording", () => {
        const languagesFor = (code: string) => scribeResponseToTranscript({
            language_code: code,
            language_probability: 0.99,
            text: "Добар дан.",
            words: scribeWords([["Добар дан.", 0, 0.5]]),
            audio_duration_secs: 0.6,
        }, 10).transcription.languages;
        expect(languagesFor("srp")).toEqual(["sr"]);
        expect(languagesFor("ukr")).toEqual(["uk"]);
    });

    it("falls back to the last utterance end when audio_duration_secs is missing", () => {
        const transcript = scribeResponseToTranscript({ ...response, audio_duration_secs: null }, 35);

        expect(transcript.metadata.audio_duration).toBe(1.0);
    });
});

describe("pyannote merge over Scribe word timestamps", () => {
    const speakers: DiarizationSpeaker[] = [
        { speaker: "SPEAKER_00", match: null, confidence: {} },
        { speaker: "SPEAKER_01", match: null, confidence: {} },
    ];

    it("assigns each utterance to the right pyannote speaker", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });

        // A roll-call style exchange: chair speaks 0–4s, member answers 4.5–7s
        const response: ScribeResponse = {
            language_code: "ell",
            language_probability: 0.99,
            text: "Ο κύριος Παπαδόπουλος; Παρών.",
            words: scribeWords([
                ["Ο", 0.2, 0.3],
                ["κύριος", 0.4, 0.9],
                ["Παπαδόπουλος;", 1.0, 1.9],
                ["Παρών.", 4.6, 5.2],
            ]),
            audio_duration_secs: 7,
        };
        const diarization = [
            { start: 0, end: 4, speaker: "SPEAKER_00" },
            { start: 4.5, end: 7, speaker: "SPEAKER_01" },
        ];

        const transcript = scribeResponseToTranscript(response, 35);
        const merged = await applyDiarization({ diarization, speakers, transcript });

        expect(merged.transcription.utterances).toHaveLength(2);
        expect(merged.transcription.utterances[0]).toMatchObject({ text: "Ο κύριος Παπαδόπουλος;", speaker: 1 });
        expect(merged.transcription.utterances[1]).toMatchObject({ text: "Παρών.", speaker: 2 });

        vi.restoreAllMocks();
    });

    it("matches an utterance that slightly overhangs its diarization segment", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });

        // Last word ends 0.3s after the pyannote segment ends — small timestamp skew
        // between Scribe and pyannote should not prevent a match
        const response: ScribeResponse = {
            language_code: "ell",
            language_probability: 0.99,
            text: "Προχωράμε στο επόμενο θέμα. Ευχαριστώ.",
            words: scribeWords([
                ["Προχωράμε", 0.2, 0.8],
                ["στο", 0.9, 1.1],
                ["επόμενο", 1.2, 1.8],
                ["θέμα.", 1.9, 2.4],
                ["Ευχαριστώ.", 4.8, 5.3],
            ]),
            audio_duration_secs: 6,
        };
        const diarization = [
            { start: 0, end: 2.5, speaker: "SPEAKER_00" },
            { start: 4.7, end: 5.0, speaker: "SPEAKER_01" },
        ];

        const transcript = scribeResponseToTranscript(response, 35);
        const merged = await applyDiarization({ diarization, speakers, transcript });

        expect(merged.transcription.utterances).toHaveLength(2);
        expect(merged.transcription.utterances[1]).toMatchObject({ text: "Ευχαριστώ.", speaker: 2 });

        vi.restoreAllMocks();
    });
});

describe("ScribeTranscriber queue", () => {
    it("starts a queued request in its caller's context, not in that of the request that freed the slot", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });
        const transcriber = new ScribeTranscriber();
        const started: string[] = [];
        const releases: Array<() => void> = [];
        vi.spyOn(transcriber as unknown as { transcribeSegment: (audioUrl: string) => Promise<Transcript> }, "transcribeSegment")
            .mockImplementation(async (audioUrl: string) => {
                started.push(`${audioUrl} in ${getRunState()?.run.taskId}`);
                await new Promise<void>(resolve => releases.push(resolve));
                return { metadata: { audio_duration: 0 }, transcription: { languages: [], full_transcript: "", utterances: [] } } as unknown as Transcript;
            });
        const inTask = (taskId: string, count: number) => runWithRunState(
            { run: { traceId: taskId.repeat(32), taskType: "transcribe", taskVersion: 1, taskId, env: "development", startedAt: "" }, phases: [], calls: [] },
            () => Promise.all(Array.from({ length: count }, (_, i) => transcriber.transcribe({ audioUrl: `${taskId}${i}`, label: `${taskId}${i}` }))),
        );
        const settle = () => new Promise(resolve => setTimeout(resolve, 10));

        // Task A fills every slot; task B's one request waits in the queue.
        const a = inTask("a", SCRIBE_LIMIT);
        const b = inTask("b", 1);
        await settle();
        expect(started).toHaveLength(SCRIBE_LIMIT);

        releases[0]();
        await settle();
        expect(started).toContain("b0 in b");

        releases.slice(1).forEach(release => release());
        await settle();
        await Promise.all([a, b]);
    });
});

describe("the cancel signal of a task with 12 segments", () => {
    const SEGMENTS = 12;

    afterEach(() => {
        scribeApi.url = undefined;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("gives no leak warning, holds one listener for each segment that waits, and none after the end", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });
        vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
        const api = await startHangingApi();
        scribeApi.url = api.url;
        const control = newTaskControl("a");
        const listeners = () => getEventListeners(control.cancel.signal, "abort").length;
        let whileOpen: number | undefined;

        try {
            const warnings = await listenerWarnings(async () => {
                const result = runWithTaskControl(control, () => transcribe({
                    segments: Array.from({ length: SEGMENTS }, (_, i) => ({ url: `https://audio.invalid/a${i}.mp3`, start: i * 900 })),
                }, () => { }));
                await vi.waitFor(() => expect(api.open).toHaveLength(SCRIBE_LIMIT));
                whileOpen = listeners();
                for (let i = 0; i < SEGMENTS; i++) {
                    await vi.waitFor(() => expect(api.open.length).toBeGreaterThan(i), { interval: 5 });
                    api.open[i]
                        .writeHead(200, { "Content-Type": "application/json" })
                        .end(JSON.stringify({ language_code: "ell", language_probability: 1, text: "", words: [], audio_duration_secs: 1 }));
                }
                await result;
            });

            expect.soft(warnings).toEqual([]);
            expect.soft(whileOpen).toBe(SEGMENTS);
            expect.soft(listeners()).toBe(0);
        } finally {
            await api.close();
        }
    });
});

describe("a cancelled transcription", () => {
    let api: Awaited<ReturnType<typeof startHangingApi>>;
    let logs: string[];

    beforeEach(async () => {
        logs = [];
        vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
        vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
        api = await startHangingApi();
        scribeApi.url = api.url;
    });

    afterEach(async () => {
        scribeApi.url = undefined;
        await api.close();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    const segments = (name: string, count: number) => ({
        segments: Array.from({ length: count }, (_, i) => ({ url: `https://audio.invalid/${name}${i}.mp3`, start: i * 900 })),
    });
    const requestsOf = (name: string) => api.seen.filter(body => body.includes(`audio.invalid/${name}`)).length;
    const settle = () => new Promise(resolve => setTimeout(resolve, 100));
    const answer = (index: number) => api.open[index]
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ language_code: "ell", language_probability: 1, text: "", words: [], audio_duration_secs: 1 }));

    it("ends the task at once, with two requests open and a third in the queue, and sends no other request", async () => {
        const task = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("a", SCRIBE_LIMIT + 1));
        await vi.waitFor(() => expect(api.seen).toHaveLength(SCRIBE_LIMIT));

        const last = await task.cancel();

        expect(last).toMatchObject({ status: "cancelled" });
        expect(last).not.toHaveProperty("error");
        await settle();
        expect(api.seen).toHaveLength(SCRIBE_LIMIT);
        expect(logs.join("\n")).not.toContain("retrying");
        expect(logs.join("\n")).not.toContain("FAILED");
    });

    it("ends the task at once while the body of an answer arrives", async () => {
        const task = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("a", 1));
        await vi.waitFor(() => expect(api.open).toHaveLength(1));
        api.open[0].writeHead(200, { "Content-Type": "application/json" }).write("{");
        await settle();

        expect(await task.cancel()).toMatchObject({ status: "cancelled" });
        await settle();
        expect(api.seen).toHaveLength(1);
    });

    it("leaves the requests of another task alone, and frees its slot for them", async () => {
        const cancelled = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("a", 1));
        await vi.waitFor(() => expect(requestsOf("a")).toBe(1));
        const other = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("b", 2));
        await vi.waitFor(() => expect(requestsOf("b")).toBe(1));

        expect(await cancelled.cancel()).toMatchObject({ status: "cancelled" });
        await vi.waitFor(() => expect(requestsOf("b")).toBe(2));

        answer(1);
        answer(2);
        await other.completion;
        expect(other.lastCallback()).toMatchObject({ status: "success" });
    });

    it("leaves the queue at once when another task holds every slot", async () => {
        const other = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("b", SCRIBE_LIMIT));
        await vi.waitFor(() => expect(requestsOf("b")).toBe(SCRIBE_LIMIT));
        const queued = startTask((args: TranscribeArgs) => transcribe(args, () => { }), segments("a", 1));
        await settle();

        expect(await queued.cancel()).toMatchObject({ status: "cancelled" });

        api.open.forEach((_, index) => answer(index));
        await other.completion;
        expect(other.lastCallback()).toMatchObject({ status: "success" });
        expect(requestsOf("a")).toBe(0);
    });

    it("keeps the time limit of 10 minutes for a request", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const received = async (count: number) => {
            while (api.seen.length < count) await new Promise(resolve => setImmediate(resolve));
        };
        const result = new ScribeTranscriber().transcribe({ audioUrl: "https://audio.invalid/a0.mp3" });
        await received(1);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
        expect(logs.join("\n")).not.toContain("retrying");
        await vi.advanceTimersByTimeAsync(1);
        for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
        expect(logs.join("\n")).toContain("retrying in 5s: The operation was aborted due to timeout");

        await vi.advanceTimersByTimeAsync(5000);
        await received(2);
        answer(1);
        await result;
    });
});

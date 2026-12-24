import { afterEach, describe, it, expect, vi } from "vitest";
import { buildFfmpegSplitArgs, segmentFileName, splitAudioDiarization } from "./splitAudioDiarization.js";
import { startTask } from "../lib/cancelFixtures.js";
import { runFfmpeg } from "../lib/childProcess.js";

vi.mock("../lib/childProcess.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../lib/childProcess.js")>(),
    runFfmpeg: vi.fn(async () => { throw new Error("ffmpeg failed"); }),
}));

describe("segmentFileName", () => {
    it("embeds the time range so different segmentations get different names", () => {
        // uploadToSpaces skips uploading when an object with the derived key and same size already exists,
        // so a name collision across runs silently serves stale audio
        const hourly = segmentFileName("vid_segment_1", 3600, 7200);
        const quarterly = segmentFileName("vid_segment_1", 900, 1800);

        expect(hourly).toBe("vid_segment_1_3600-7200.mp3");
        expect(quarterly).toBe("vid_segment_1_900-1800.mp3");
        expect(hourly).not.toBe(quarterly);
    });

    it("rounds fractional silence-derived boundaries", () => {
        expect(segmentFileName("vid_segment_0", 0, 887.4)).toBe("vid_segment_0_0-887.mp3");
    });
});

// These properties are invisible at runtime: ffmpeg produces identical output
// with -ss after -i or with re-encoding, just orders of magnitude slower on
// long files. A test is the only guard against silently reverting them.
describe("buildFfmpegSplitArgs", () => {
    it("places -ss/-t before -i so ffmpeg seeks instead of decoding from the start", () => {
        const args = buildFfmpegSplitArgs("/in.mp3", "/out.mp3", 3000.5, 60.25);

        expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
        expect(args.indexOf("-t")).toBeLessThan(args.indexOf("-i"));
        expect(args).toEqual(["-y", "-ss", "3000.500", "-t", "60.250", "-i", "/in.mp3", "-c:a", "copy", "/out.mp3"]);
    });

    it("stream-copies mp3 input instead of re-encoding", () => {
        const args = buildFfmpegSplitArgs("/in.mp3", "/out.mp3", 0, 60);

        expect(args.join(" ")).toContain("-c:a copy");
        expect(args.join(" ")).not.toContain("libmp3lame");
    });

    it("re-encodes non-mp3 input, which cannot be stream-copied into an mp3 container", () => {
        const args = buildFfmpegSplitArgs("/in.wav", "/out.mp3", 0, 60);

        expect(args.join(" ")).toContain("-acodec libmp3lame");
        expect(args.join(" ")).not.toContain("copy");
    });
});

describe("splitAudioDiarization", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("ends at once when it is cancelled in the pause before a second split", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });
        const failed = vi.spyOn(console, "error").mockImplementation(() => { });
        const task = startTask(splitAudioDiarization, {
            file: "/nonexistent/in.mp3",
            diarization: [{ start: 0, end: 5, speaker: "A" }, { start: 8, end: 14, speaker: "B" }],
            maxDuration: 10,
        });
        await vi.waitFor(() => expect(failed).toHaveBeenCalledWith("FFmpeg attempt 1 failed:", expect.any(Error)));

        const last = await task.cancel();

        expect(last).toMatchObject({ status: "cancelled" });
        expect(last).not.toHaveProperty("error");
        expect(runFfmpeg).toHaveBeenCalledTimes(1);
    });
});

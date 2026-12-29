import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type aws from "aws-sdk";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { startTask } from "../lib/cancelFixtures.js";
import { isMissingObjectError, overwriteSpacesObject, putPublicFile, resolveUploadKey, uploadToSpaces } from "./uploadToSpaces.js";
import { spacesUrlForKey } from "./utils/spacesUrl.js";

describe("putPublicFile", () => {
    afterEach(() => vi.restoreAllMocks());

    it("uploads the file stream to the given key as public-read with a derived content-type", async () => {
        const stream = Readable.from(["data"]) as unknown as fs.ReadStream;
        vi.spyOn(fs, "createReadStream").mockReturnValue(stream);
        const upload = vi.fn(() => ({ promise: () => Promise.resolve() }));
        const fakeClient = { upload } as unknown as aws.S3;

        await putPublicFile(fakeClient, "my-bucket", "uploads/a.mp4", "/tmp/a.mp4");

        expect(fs.createReadStream).toHaveBeenCalledWith("/tmp/a.mp4");
        expect(upload).toHaveBeenCalledOnce();
        expect(upload).toHaveBeenCalledWith(
            expect.objectContaining({
                Bucket: "my-bucket",
                Key: "uploads/a.mp4",
                ACL: "public-read",
                ContentType: "video/mp4",
                Body: stream,
            }),
        );
    });

    it("throws (without touching the filesystem) when the content-type can't be derived", async () => {
        const createReadStream = vi.spyOn(fs, "createReadStream");
        const upload = vi.fn(() => ({ promise: () => Promise.resolve() }));
        const fakeClient = { upload } as unknown as aws.S3;

        await expect(putPublicFile(fakeClient, "my-bucket", "k", "/tmp/no-extension")).rejects.toThrow(
            /Content type/,
        );
        expect(createReadStream).not.toHaveBeenCalled();
        expect(upload).not.toHaveBeenCalled();
    });
});

describe("resolveUploadKey", () => {
    // Probe stub: maps fileName -> byte size of the object already in the bucket.
    const bucketWith = (objects: Record<string, number>) =>
        async (fileName: string) =>
            fileName in objects ? { contentLength: objects[fileName] } : null;

    it("uses the base name when nothing is in the bucket yet", async () => {
        const result = await resolveUploadKey("vid_v1.mp4", 100, bucketWith({}));

        expect(result).toEqual({ fileName: "vid_v1.mp4", reuse: false });
    });

    it("reuses an existing object of the same size, so retries don't re-upload", async () => {
        const result = await resolveUploadKey("vid_v1.mp4", 100, bucketWith({ "vid_v1.mp4": 100 }));

        expect(result).toEqual({ fileName: "vid_v1.mp4", reuse: true });
    });

    it("allocates the next suffix when the existing object holds different content", async () => {
        const result = await resolveUploadKey("vid_v1.mp4", 200, bucketWith({ "vid_v1.mp4": 100 }));

        expect(result).toEqual({ fileName: "vid_v1_2.mp4", reuse: false });
    });

    it("reuses a later revision whose size matches rather than allocating another", async () => {
        const bucket = bucketWith({ "vid_v1.mp4": 100, "vid_v1_2.mp4": 200 });

        const result = await resolveUploadKey("vid_v1.mp4", 200, bucket);

        expect(result).toEqual({ fileName: "vid_v1_2.mp4", reuse: true });
    });

    it("falls back to a unique name once the suffix range is exhausted", async () => {
        const taken: Record<string, number> = { "vid_v1.mp4": 1 };
        for (let n = 2; n <= 10; n++) taken[`vid_v1_${n}.mp4`] = n;

        const result = await resolveUploadKey("vid_v1.mp4", 999, bucketWith(taken));

        expect(result.reuse).toBe(false);
        expect(result.fileName).not.toBe("vid_v1.mp4");
        expect(result.fileName).toMatch(/\.mp4$/);
        expect(taken[result.fileName]).toBeUndefined();
    });
});

describe("isMissingObjectError", () => {
    // This classification decides between "upload fresh" and "abort the task":
    // a wrong answer here makes every upload fail on its first head probe.
    it("accepts the SDK NotFound code and any bare 404", () => {
        expect(isMissingObjectError({ code: "NotFound" })).toBe(true);
        expect(isMissingObjectError({ statusCode: 404 })).toBe(true);
        expect(isMissingObjectError({ code: "NoSuchBucket", statusCode: 404 })).toBe(true);
    });

    it("rejects everything else", () => {
        expect(isMissingObjectError({ statusCode: 500 })).toBe(false);
        expect(isMissingObjectError({ code: "AccessDenied", statusCode: 403 })).toBe(false);
        expect(isMissingObjectError(new Error("network down"))).toBe(false);
        expect(isMissingObjectError(null)).toBe(false);
        expect(isMissingObjectError(undefined)).toBe(false);
    });
});

describe("uploadToSpaces logs", () => {
    // A voiceprint clip is public-read under voiceprints/<cityId>/<personId>/, and the app
    // deletes it when consent ends; a log line that names its location outlives that deletion.
    const BUCKET = "STUB_BUCKET";
    let server: http.Server;
    let host: string;
    let headStatus: number;
    let clip: string;

    const lines = (spy: { mock: { calls: unknown[][] } }) =>
        spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");

    beforeEach(async () => {
        headStatus = 404;
        server = http.createServer((req, res) => {
            req.resume();
            req.on("end", () => {
                res.writeHead(req.method === "HEAD" ? headStatus : 200, { ETag: '"0"' });
                res.end();
            });
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        host = `127.0.0.1:${(server.address() as { port: number }).port}`;
        vi.stubEnv("DO_SPACES_ENDPOINT", `http://${host}`);
        // The stub is a local storage, whose files are addressed through this app.
        vi.stubEnv("PUBLIC_URL", "https://tunnel.example");
        vi.stubEnv("DO_SPACES_BUCKET", BUCKET);
        vi.stubEnv("DO_SPACES_KEY", "k");
        vi.stubEnv("DO_SPACES_SECRET", "s");
        clip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "upload-log-")), "clip.mp3");
        fs.writeFileSync(clip, Buffer.alloc(2048, 1));
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        fs.rmSync(path.dirname(clip), { recursive: true, force: true });
        await new Promise<void>((done) => server.close(() => done()));
    });

    const expectNoLocation = (log: string) => {
        expect(log).toContain("clip_v1.mp3");
        expect(log).not.toContain("voiceprints/");
        expect(log).not.toContain("PERSON");
        expect(log).not.toContain(host);
        expect(log).not.toContain(BUCKET);
    };

    it("names the uploaded file, not its URL, and still returns the URL", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});

        const urls = await uploadToSpaces({ files: [clip], spacesPath: "voiceprints/CITY/PERSON" }, () => {});

        expect(urls).toEqual([`https://tunnel.example/dev/files/${BUCKET}/voiceprints/CITY/PERSON/clip_v1.mp3`]);
        expect(lines(log)).toContain("Uploaded file clip_v1.mp3");
        expectNoLocation(lines(log));
    });

    it("names the file, not its key, when the existence check fails", async () => {
        headStatus = 403;
        vi.spyOn(console, "log").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        await expect(
            uploadToSpaces({ files: [clip], spacesPath: "voiceprints/CITY/PERSON" }, () => {}),
        ).rejects.toBeTruthy();

        const message = error.mock.calls.map((args) => String(args[0])).join("\n");
        expectNoLocation(message);
    });
});

describe("a cancelled upload", () => {
    let dir: string;
    let storage: http.Server;
    let requests: string[];
    let puts: http.IncomingMessage[];
    let holdHead: boolean;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "cancel-upload-"));
        requests = [];
        puts = [];
        holdHead = false;
        // A storage that takes an upload and never confirms it
        storage = http.createServer((req, res) => {
            requests.push(`${req.method} ${req.url}`);
            if (req.method === "HEAD") return void (holdHead || res.writeHead(404).end());
            if (req.method === "POST") return void res.end("<InitiateMultipartUploadResult><UploadId>U1</UploadId></InitiateMultipartUploadResult>");
            if (req.method === "DELETE") return void res.writeHead(204).end();
            puts.push(req.resume());
        });
        await new Promise<void>(resolve => storage.listen(0, "127.0.0.1", resolve));
        vi.stubEnv("DO_SPACES_ENDPOINT", `http://127.0.0.1:${(storage.address() as { port: number }).port}`);
        vi.stubEnv("DO_SPACES_BUCKET", "STUB_BUCKET");
        vi.stubEnv("DO_SPACES_KEY", "k");
        vi.stubEnv("DO_SPACES_SECRET", "s");
        vi.spyOn(console, "error").mockImplementation(() => { });
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await new Promise<void>(resolve => { storage.close(() => resolve()); storage.closeAllConnections(); });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("does not open the file of a task that was cancelled just before, whose cleanup then deletes it", async () => {
        const file = path.join(dir, "clip.mp4");
        fs.writeFileSync(file, "video");
        const uncaught: unknown[] = [];
        const onUncaught = (error: unknown) => { uncaught.push(error); };
        const others = process.listeners("uncaughtException");
        process.removeAllListeners("uncaughtException").on("uncaughtException", onUncaught);
        try {
            let ended!: Promise<unknown>;
            let reachedUpload = false;
            const task = startTask(async () => {
                await new Promise(resolve => setImmediate(resolve));
                // The task runs, and reaches the upload with no checkpoint after the cancel
                ended = task.cancel(5_000);
                const upload = overwriteSpacesObject(spacesUrlForKey("videos/clip.mp4"), file);
                fs.rmSync(file);
                // Not an earlier failure, which would never open the file
                await expect(upload).rejects.toMatchObject({ name: "TaskCancelledError" });
                reachedUpload = true;
                return upload;
            }, {});
            await task.completion;

            expect(await ended).toMatchObject({ status: "cancelled" });
            expect(reachedUpload).toBe(true);
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(uncaught).toEqual([]);
            expect(requests).toEqual([]);
        } finally {
            process.removeListener("uncaughtException", onUncaught);
            for (const listener of others) process.on("uncaughtException", listener);
        }
    });

    it.each([
        ["one request", 1024, 1],
        ["parts", 12 * 1024 * 1024, 3],
    ])("ends at once when the file goes in %s, and leaves nothing open", async (kind, bytes, expectedPuts) => {
        const file = path.join(dir, "clip.mp4");
        fs.writeFileSync(file, Buffer.alloc(bytes));

        const task = startTask(uploadToSpaces, { files: file, spacesPath: "videos" });
        await vi.waitFor(() => expect(puts).toHaveLength(expectedPuts), 5_000);
        const callback = await task.cancel();

        expect(callback).toMatchObject({ status: "cancelled" });
        expect(callback).not.toHaveProperty("error");
        await vi.waitFor(() => expect(puts.every(put => put.destroyed)).toBe(true));
        // The parts that arrived cost storage until the upload is given up
        if (kind === "parts") await vi.waitFor(() => expect(requests.some(r => r.startsWith("DELETE") && r.includes("uploadId=U1"))).toBe(true));
        expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("Error uploading"), expect.anything());
    });
});

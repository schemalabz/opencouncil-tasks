import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// vi.hoisted runs before imports — set env vars for the "has credentials" tests
const { savedTokenId, savedTokenSecret } = vi.hoisted(() => {
    const savedTokenId = process.env.MUX_TOKEN_ID;
    const savedTokenSecret = process.env.MUX_TOKEN_SECRET;
    process.env.MUX_TOKEN_ID = "test-token-id";
    process.env.MUX_TOKEN_SECRET = "test-token-secret";
    return { savedTokenId, savedTokenSecret };
});

import { createMuxAsset, deleteMuxAsset } from "./mux.js";

function createResponse(ok: boolean, body: unknown, status?: number): Response {
    return {
        ok,
        status: status ?? (ok ? 200 : 500),
        json: async () => body,
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    } as Response;
}

const MUX_ASSET = {
    data: { id: "asset-123", status: "ready", playback_ids: [{ id: "playback-abc" }] },
};

function assetWithStatus(status: string, extra: Record<string, unknown> = {}): unknown {
    return { data: { id: "asset-123", status, playback_ids: [{ id: "playback-abc" }], ...extra } };
}

// A fake clock that `sleep` advances, so readiness timeouts run without real waiting
// (same pattern as downloadUntilComplete tests in downloadYTV.test.ts).
function fakeClock() {
    let t = 0;
    return {
        now: () => t,
        sleep: vi.fn(async (ms: number) => { t += ms; }),
    };
}

const FAST_POLL = { pollIntervalMs: 1_000, readyTimeoutMs: 60_000 };

describe("createMuxAsset", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let fetchSpy: any;

    beforeEach(() => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unmocked fetch"));
        process.env.MUX_TOKEN_ID = "test-token-id";
        process.env.MUX_TOKEN_SECRET = "test-token-secret";
    });

    afterEach(() => {
        vi.restoreAllMocks();
        // Restore original env vars
        if (savedTokenId !== undefined) process.env.MUX_TOKEN_ID = savedTokenId;
        else delete process.env.MUX_TOKEN_ID;
        if (savedTokenSecret !== undefined) process.env.MUX_TOKEN_SECRET = savedTokenSecret;
        else delete process.env.MUX_TOKEN_SECRET;
    });

    it("returns mock result when credentials are missing", async () => {
        delete process.env.MUX_TOKEN_ID;
        delete process.env.MUX_TOKEN_SECRET;

        const result = await createMuxAsset("https://example.com/video.mp4");

        expect(result.playbackId).toMatch(/^MOCK_/);
        expect(result.assetId).toMatch(/^MOCK_ASSET_/);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws on non-OK POST response", async () => {
        fetchSpy.mockResolvedValueOnce(createResponse(false, "Bad Request", 400));

        await expect(createMuxAsset("https://example.com/video.mp4"))
            .rejects.toThrow("Mux asset creation failed (HTTP 400): Bad Request");
    });

    it("returns playback ID and asset ID immediately when already ready", async () => {
        fetchSpy.mockResolvedValueOnce(createResponse(true, MUX_ASSET));

        const result = await createMuxAsset("https://example.com/video.mp4");

        expect(result).toEqual({ playbackId: "playback-abc", assetId: "asset-123" });
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        // Verify POST request
        const [postUrl, postInit] = fetchSpy.mock.calls[0];
        expect(postUrl).toBe("https://api.mux.com/video/v1/assets");
        expect((postInit as RequestInit).method).toBe("POST");
    });

    it("polls until the asset is ready and only then returns", async () => {
        const clock = fakeClock();
        fetchSpy
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("ready")));

        const result = await createMuxAsset("https://example.com/video.mp4", { ...FAST_POLL, ...clock });

        expect(result).toEqual({ playbackId: "playback-abc", assetId: "asset-123" });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(clock.sleep).toHaveBeenCalledTimes(1);
        expect(clock.sleep).toHaveBeenCalledWith(1_000);
        const [getUrl, getInit] = fetchSpy.mock.calls[1];
        expect(getUrl).toBe("https://api.mux.com/video/v1/assets/asset-123");
        expect(((getInit as RequestInit).method ?? "GET")).toBe("GET");
    });

    it("throws when the asset errors instead of returning its playback ID", async () => {
        const clock = fakeClock();
        fetchSpy
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("errored", {
                errors: { type: "processing_error", messages: ["could not build first segment"] },
            })));

        const err = await createMuxAsset("https://example.com/video.mp4", { ...FAST_POLL, ...clock })
            .catch((e: unknown) => e as Error);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/errored/);
        expect((err as Error).message).toMatch(/could not build first segment/);
    });

    it("throws after the readiness timeout while still preparing", async () => {
        const clock = fakeClock();
        fetchSpy
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValue(createResponse(true, assetWithStatus("preparing")));

        await expect(createMuxAsset("https://example.com/video.mp4", {
            pollIntervalMs: 1_000, readyTimeoutMs: 2_500, ...clock,
        })).rejects.toThrow(/not ready within|did not become ready/);
        // Bounded: POST plus a small number of status checks, never an unbounded loop.
        expect(fetchSpy.mock.calls.length).toBeGreaterThan(1);
        expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(4);
    });

    it("retries a transient status check failure until ready", async () => {
        const clock = fakeClock();
        fetchSpy
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValueOnce(createResponse(false, "temporary failure", 500))
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("ready")));

        const result = await createMuxAsset("https://example.com/video.mp4", { ...FAST_POLL, ...clock });

        expect(result).toEqual({ playbackId: "playback-abc", assetId: "asset-123" });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    it("throws immediately on a non-retryable status check failure", async () => {
        const clock = fakeClock();
        fetchSpy
            .mockResolvedValueOnce(createResponse(true, assetWithStatus("preparing")))
            .mockResolvedValueOnce(createResponse(false, "unauthorized", 401));

        await expect(createMuxAsset("https://example.com/video.mp4", { ...FAST_POLL, ...clock }))
            .rejects.toThrow("Mux asset status check failed (HTTP 401): unauthorized");
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(clock.sleep).not.toHaveBeenCalled();
    });
});

describe("deleteMuxAsset", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let fetchSpy: any;

    beforeEach(() => {
        fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unmocked fetch"));
        process.env.MUX_TOKEN_ID = "test-token-id";
        process.env.MUX_TOKEN_SECRET = "test-token-secret";
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (savedTokenId !== undefined) process.env.MUX_TOKEN_ID = savedTokenId;
        else delete process.env.MUX_TOKEN_ID;
        if (savedTokenSecret !== undefined) process.env.MUX_TOKEN_SECRET = savedTokenSecret;
        else delete process.env.MUX_TOKEN_SECRET;
    });

    it("deletes the asset successfully", async () => {
        fetchSpy.mockResolvedValueOnce(createResponse(true, "", 204));

        await deleteMuxAsset("asset-123");

        expect(fetchSpy).toHaveBeenCalledOnce();
        const [url, init] = fetchSpy.mock.calls[0];
        expect(url).toBe("https://api.mux.com/video/v1/assets/asset-123");
        expect((init as RequestInit).method).toBe("DELETE");
    });

    it("skips deletion when no credentials", async () => {
        delete process.env.MUX_TOKEN_ID;
        delete process.env.MUX_TOKEN_SECRET;

        await deleteMuxAsset("asset-123");

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("throws on non-OK response", async () => {
        fetchSpy.mockResolvedValueOnce(createResponse(false, "Not Found", 404));

        await expect(deleteMuxAsset("asset-123"))
            .rejects.toThrow("Mux asset deletion failed (HTTP 404): Not Found");
    });
});

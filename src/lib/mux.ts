import dotenv from "dotenv";
import { abortableSleep, getTaskControl, throwIfCancelled } from "./taskControl.js";

dotenv.config();

const MUX_ASSETS_URL = "https://api.mux.com/video/v1/assets";

export type MuxResult = { playbackId: string; assetId: string };

/** Mux asset lifecycle statuses (https://docs.mux.com/api-reference/video/assets). */
export type MuxAssetStatus = "preparing" | "ready" | "errored";

export type CreateMuxAssetOptions = {
    /** Interval between readiness polls. Default: MUX_ASSET_READY_POLL_MS, or 10s. */
    pollIntervalMs?: number;
    /** Bounded wait for readiness before failing. Default: MUX_ASSET_READY_TIMEOUT_MS, or 30min. */
    readyTimeoutMs?: number;
    /** Injectable sleep for tests. Default: abortable sleep tied to task cancellation. */
    sleep?: (ms: number) => Promise<void>;
    /** Injectable clock for tests. Default: Date.now. */
    now?: () => number;
};

function getMuxCredentials(): { authHeader: string } | null {
    const tokenId = process.env.MUX_TOKEN_ID;
    const tokenSecret = process.env.MUX_TOKEN_SECRET;
    if (!tokenId || !tokenSecret) return null;
    return {
        authHeader: `Basic ${Buffer.from(`${tokenId}:${tokenSecret}`).toString("base64")}`,
    };
}

export function hasMuxCredentials(): boolean {
    return getMuxCredentials() !== null;
}

// Same env parsing as the livestream download wait in downloadYTV.ts: a positive
// finite number, else the fallback.
function envNumber(name: string, fallback: number): number {
    const raw = process.env[name];
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function positiveOr(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

// Generate a mock MUX playback ID
const generateMockId = (prefix: string): string => {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 8);
    return `${prefix}_${timestamp}_${random}`;
};

type MuxAssetErrors = { type?: string; messages?: string[] };

function formatMuxErrors(errors: unknown): string {
    if (!errors || typeof errors !== "object") return errors ? `: ${JSON.stringify(errors)}` : "";
    const { type, messages } = errors as MuxAssetErrors;
    const detail = [type, ...(messages ?? [])].filter(Boolean).join(": ");
    return detail ? `: ${detail}` : `: ${JSON.stringify(errors)}`;
}

function erroredMessage(assetId: string, errors: unknown): string {
    return `Mux asset ${assetId} errored${formatMuxErrors(errors)}`;
}

type StatusCheck =
    | { kind: "ready" }
    | { kind: "errored"; errors: unknown }
    | { kind: "preparing"; status: string }
    | { kind: "transient"; message: string };

async function checkAssetStatus(assetId: string, authHeader: string): Promise<StatusCheck> {
    let response: Response;
    try {
        response = await fetch(`${MUX_ASSETS_URL}/${assetId}`, {
            headers: { Authorization: authHeader },
        });
    } catch (err) {
        return { kind: "transient", message: err instanceof Error ? err.message : String(err) };
    }

    if (!response.ok) {
        const body = await response.text();
        // A 429 or 5xx status check may succeed moments later; any other 4xx
        // (bad credentials, unknown asset) will fail the same way every poll.
        if (response.status === 429 || response.status >= 500) {
            return { kind: "transient", message: `HTTP ${response.status}: ${body}` };
        }
        throw new Error(`Mux asset status check failed (HTTP ${response.status}): ${body}`);
    }

    let json: { data?: { status?: string; errors?: unknown } };
    try {
        json = await response.json();
    } catch (err) {
        return { kind: "transient", message: err instanceof Error ? err.message : String(err) };
    }
    const status: string | undefined = json.data?.status;
    if (status === "ready") return { kind: "ready" };
    if (status === "errored") return { kind: "errored", errors: json.data?.errors };
    return { kind: "preparing", status: typeof status === "string" ? status : "unknown" };
}

/**
 * Polls the asset until Mux reports it ready, so callers never receive a playback
 * ID for a still-encoding or permanently broken asset. A transient status check
 * (network error, 429, 5xx) retries on the same bounded deadline; an `errored`
 * asset or a non-retryable status response fails immediately. The sleep wakes on
 * task cancellation, like the batch poll loops in ai.ts.
 */
async function waitForMuxAssetReady(
    assetId: string,
    authHeader: string,
    config: { pollIntervalMs: number; readyTimeoutMs: number },
    sleep: (ms: number) => Promise<void>,
    now: () => number,
): Promise<void> {
    const deadline = now() + config.readyTimeoutMs;
    let lastStatus = "preparing";
    let lastTransientError: string | undefined;

    while (true) {
        throwIfCancelled();
        const check = await checkAssetStatus(assetId, authHeader);
        throwIfCancelled();
        if (check.kind === "ready") {
            console.log(`Mux asset ready: ${assetId}`);
            return;
        }
        if (check.kind === "errored") {
            throw new Error(erroredMessage(assetId, check.errors));
        }
        if (check.kind === "transient") {
            lastTransientError = check.message;
            console.warn(`Mux asset ${assetId} status check failed transiently, will retry: ${check.message}`);
        } else {
            lastStatus = check.status;
            lastTransientError = undefined;
            console.log(`Mux asset ${assetId} status: ${check.status}`);
        }

        if (now() + config.pollIntervalMs >= deadline) break;
        await sleep(config.pollIntervalMs);
    }

    const transientNote = lastTransientError ? ` Last status check error: ${lastTransientError}.` : "";
    throw new Error(
        `Mux asset ${assetId} not ready within ${Math.round(config.readyTimeoutMs / 1000)}s ` +
        `(last status: ${lastStatus}).${transientNote}`,
    );
}

/**
 * Create a Mux asset and return the playback ID + asset ID once the asset is
 * ready. Mux encodes asynchronously after the API call: the playback ID is
 * valid immediately, but the video is not watchable until encoding finishes,
 * and encoding can fail after the call succeeds. Polling until `ready` (or
 * failing on `errored` or timeout) keeps a still-encoding or broken asset from
 * reaching callers as if it were playable. Issue #77.
 */
export const createMuxAsset = async (videoUrl: string, options: CreateMuxAssetOptions = {}): Promise<MuxResult> => {
    const creds = getMuxCredentials();

    // If no Mux credentials, return mock IDs
    if (!creds) {
        const mockPlaybackId = generateMockId("MOCK");
        const mockAssetId = generateMockId("MOCK_ASSET");
        console.log(`No Mux credentials - generating mock IDs: ${mockPlaybackId}`);
        return { playbackId: mockPlaybackId, assetId: mockAssetId };
    }

    const response = await fetch(MUX_ASSETS_URL, {
        method: "POST",
        body: JSON.stringify({ input: videoUrl, playback_policy: ["public"], video_quality: "basic" }),
        headers: {
            "Content-Type": "application/json",
            Authorization: creds.authHeader,
        },
    });

    if (!response.ok) {
        const body = await response.text();
        throw new Error(`Mux asset creation failed (HTTP ${response.status}): ${body}`);
    }

    const data = await response.json();
    const assetId: string = data.data.id;
    const playbackId: string = data.data.playback_ids[0].id;
    const initialStatus: string | undefined = data.data.status;
    console.log(`Mux asset created: ${assetId}, playback ID: ${playbackId}`);

    if (initialStatus === "ready") {
        return { playbackId, assetId };
    }
    if (initialStatus === "errored") {
        throw new Error(erroredMessage(assetId, data.data.errors));
    }

    const config = {
        pollIntervalMs: positiveOr(options.pollIntervalMs, envNumber("MUX_ASSET_READY_POLL_MS", 10_000)),
        readyTimeoutMs: positiveOr(options.readyTimeoutMs, envNumber("MUX_ASSET_READY_TIMEOUT_MS", 30 * 60_000)),
    };
    const sleep = options.sleep ?? ((ms: number) => abortableSleep(ms, getTaskControl()?.cancel.signal));
    const now = options.now ?? (() => Date.now());
    await waitForMuxAssetReady(assetId, creds.authHeader, config, sleep, now);

    return { playbackId, assetId };
};

export const deleteMuxAsset = async (assetId: string): Promise<void> => {
    const creds = getMuxCredentials();
    if (!creds) return;

    const response = await fetch(`${MUX_ASSETS_URL}/${assetId}`, {
        method: "DELETE",
        headers: { Authorization: creds.authHeader },
    });

    if (!response.ok) {
        const body = await response.text();
        throw new Error(`Mux asset deletion failed (HTTP ${response.status}): ${body}`);
    }

    console.log(`Mux asset deleted: ${assetId}`);
};

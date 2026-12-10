import path from "path";
import cp from "child_process";
import crypto from "crypto";
import { ffmpegPath } from '../../lib/ffmpegPath.js';
import { childEnv } from '../../lib/childEnv.js';
import { assertFetchableUrl } from '../../lib/fetchableUrl.js';
import { loggableUrl } from './mediaSource.js';
import fs from "fs";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream } from "stream/web";
import { promisify } from "util";
import { uploadToSpaces } from "../uploadToSpaces.js";
import { getDataDir } from '../../lib/dataDir.js';
import { SplitMediaFileRequest, MediaType, GenerateHighlightRequest, AspectRatio } from "../../types.js";
import { errorMessage } from "../../lib/errorMessage.js";

const execFileAsync = promisify(cp.execFile);

/**
 * Get a media file's duration in seconds using ffprobe (format-level duration; works for
 * both audio and video containers). Uses execFile (no shell) so a path containing shell
 * metacharacters is treated as data, not expanded.
 */
export async function getMediaDurationSeconds(filePath: string): Promise<number> {
    const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';
    const { stdout } = await execFileAsync(ffprobePath, [
        '-v', 'quiet',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        filePath,
    ], { env: childEnv() });
    const duration = parseFloat(stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error(`Invalid media duration from ffprobe: "${stdout.trim()}" for ${filePath}`);
    }
    return duration;
}

/**
 * The first video stream's `start_time` and `avg_frame_rate` as ffprobe prints them:
 * empty strings when the file has no video stream. `ignoreEditList` reads the raw
 * timestamps, which is what Mux plays.
 */
export async function probeVideoTiming(filePath: string, { ignoreEditList }: { ignoreEditList: boolean }): Promise<{ startTime: string; avgFrameRate: string }> {
    const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';
    const { stdout } = await execFileAsync(ffprobePath, [
        '-v', 'error',
        ...(ignoreEditList ? ['-ignore_editlist', '1'] : []),
        // Uppercase V excludes cover art, which must not turn an MP3 into a video.
        '-select_streams', 'V:0',
        '-show_entries', 'stream=start_time,avg_frame_rate',
        '-of', 'default=noprint_wrappers=1',
        filePath,
    ], { env: childEnv() });
    const field = (key: string) => stdout.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1].trim() ?? '';
    return { startTime: field('start_time'), avgFrameRate: field('avg_frame_rate') };
}

// Create data directory if it doesn't exist
const dataDir = getDataDir();
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

type ResolutionPreset = {
    /** 9:16 output canvas this landscape resolution maps to (absent = borrow nearest). */
    social?: { width: number; height: number };
};

const RESOLUTION_PRESETS: Record<string, ResolutionPreset> = {
    // NOTE: keep 1280x720 first — getPresetConfig falls back to the first key
    // for unknown input resolutions.
    "1280x720": { social: { width: 720, height: 1280 } },
    "1920x1080": { social: { width: 1080, height: 1920 } },
    "640x360": {}, // borrows 1280x720's social canvas
};

/**
 * Pick the landscape preset best suited to render a 9:16 social clip from a
 * landscape source of the given resolution.
 *
 * Presets are keyed by landscape resolution but not all carry a social-9x16
 * config, so we only consider those that do. An exact match wins; otherwise we
 * take the preset whose height is nearest the source height, preferring the
 * larger preset on a tie. This caps social output at the largest social-capable
 * preset (1920x1080 → 1080x1920) and guarantees a defined social config, so a
 * source like 640x360 (default-only) safely borrows 1280x720 instead of throwing.
 */
function findSocialPresetKey(resolution: string): string {
    const socialKeys = Object.keys(RESOLUTION_PRESETS).filter(
        k => RESOLUTION_PRESETS[k].social
    );

    if (socialKeys.includes(resolution)) {
        return resolution;
    }

    const srcHeight = parseInt(resolution.split('x')[1], 10);
    return socialKeys.reduce((best, key) => {
        const keyHeight = parseInt(key.split('x')[1], 10);
        const bestHeight = parseInt(best.split('x')[1], 10);
        const dKey = Math.abs(keyHeight - srcHeight);
        const dBest = Math.abs(bestHeight - srcHeight);
        if (dKey < dBest) return key;
        if (dKey === dBest && keyHeight > bestHeight) return key; // tie → larger preset
        return best;
    });
}

/**
 * Get preset configuration and dimensions for a given resolution and aspect ratio
 * Handles 9:16 aspect ratio by finding corresponding 16:9 preset
 * Uses sequential fallback (first available preset) if exact match not found
 */
export function getPresetConfig(resolution: string, aspectRatio: AspectRatio): {
    dimensions: { width: number; height: number };
} {
    // Handle 9:16 aspect ratio by finding the matching landscape preset (presets
    // are landscape-keyed) and swapping its dimensions to portrait for the output.
    if (aspectRatio === 'social-9x16') {
        const presetKey = findSocialPresetKey(resolution);
        const [presetWidth, presetHeight] = presetKey.split('x').map(n => parseInt(n, 10));
        return {
            dimensions: { width: presetHeight, height: presetWidth } // Swapped landscape→portrait
        };
    }

    // Default aspect ratio - direct lookup with fallback
    if (RESOLUTION_PRESETS[resolution]) {
        const [width, height] = resolution.split('x').map(n => parseInt(n, 10));
        return {
            dimensions: { width, height }
        };
    }

    // Fallback: use first available preset
    const firstPresetKey = Object.keys(RESOLUTION_PRESETS)[0];
    const [fallbackWidth, fallbackHeight] = firstPresetKey.split('x').map(n => parseInt(n, 10));
    return {
        dimensions: { width: fallbackWidth, height: fallbackHeight }
    };
}

/**
 * Get video resolution using ffprobe
 * @param videoPath Path to the video file
 * @returns Promise<{width: number, height: number}> Video dimensions
 */
export async function getVideoResolution(videoPath: string): Promise<{width: number, height: number}> {
    try {
        console.log(`🔍 Getting video resolution for: ${videoPath}`);
        
        // Resolve ffprobe path: allow override via env, fallback to system ffprobe
        const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';
        
        // Use ffprobe to get video stream dimensions
        const { stdout, stderr } = await execFileAsync(ffprobePath, [
            '-v', 'quiet',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height',
            '-of', 'csv=p=0',
            videoPath,
        ], { env: childEnv() });
        
        if (stderr) {
            console.warn(`⚠️ ffprobe stderr: ${stderr}`);
        }
        
        // Parse the output (format: "width,height")
        const dimensions = stdout.trim().split(',');
        
        if (dimensions.length !== 2) {
            throw new Error(`Invalid ffprobe output format: ${stdout}`);
        }
        
        const width = parseInt(dimensions[0], 10);
        const height = parseInt(dimensions[1], 10);
        
        if (isNaN(width) || isNaN(height) || width <= 0 || height <= 0) {
            throw new Error(`Invalid video dimensions: ${width}x${height}`);
        }
        
        console.log(`📐 Video resolution: ${width}x${height}`);
        
        return { width, height };
        
    } catch (error) {
        console.error(`❌ Failed to get video resolution for ${videoPath}:`, error);
        throw new Error(`Failed to get video resolution: ${error instanceof Error ? error.message : String(error)}`);
    }
}

// Caller values that land in an ffmpeg filter graph. The graph language has
// its own separators and can chain a filter that reads a file, so a value is
// accepted only when it is exactly a number or a 6-digit hex color. The
// messages do not echo the value: they travel back to the caller.
const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/;

export function assertHexColor(value: unknown, name: string): string {
    if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
        throw new Error(`${name} must be a 6-digit hex color`);
    }
    return value;
}

export function assertFiniteNumber(value: unknown, name: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${name} must be a finite number`);
    }
    return value;
}

/**
 * The checks on the social options of a request. generateSocialFilter runs
 * them, and the highlight task runs them first thing, so a request with a bad
 * value is refused before the server downloads the source video.
 */
export function assertSocialOptions(options: NonNullable<GenerateHighlightRequest['render']['socialOptions']>): void {
    if (options.marginType !== undefined && options.marginType !== 'blur' && options.marginType !== 'solid') {
        throw new Error("marginType must be 'blur' or 'solid'");
    }
    if (options.zoomFactor !== undefined) {
        const zoomFactor = assertFiniteNumber(options.zoomFactor, 'zoomFactor');
        if (zoomFactor < 0.6 || zoomFactor > 1.0) {
            throw new Error('zoomFactor must be between 0.6 and 1.0');
        }
    }
    if (options.backgroundColor !== undefined) {
        assertHexColor(options.backgroundColor, 'backgroundColor');
    }
}

/**
 * Generate FFmpeg filter for social-9x16 transformation
 * Converts any input aspect ratio to 9:16 output with configurable margins and zoom
 * Now size-agnostic - works with any input dimensions
 */
export function generateSocialFilter(
    options: Required<NonNullable<GenerateHighlightRequest['render']['socialOptions']>>,
    inputVideoWidth: number,
    inputVideoHeight: number
): string {
    assertSocialOptions(options);
    const { marginType, backgroundColor, zoomFactor } = options;

    console.log(`🎬 Social filter: zoom=${zoomFactor}, marginType=${marginType}`);

    if (marginType === 'blur') {
        return generateBlurredMarginFilter(zoomFactor, inputVideoWidth, inputVideoHeight);
    }
    return generateSolidMarginFilter(zoomFactor, backgroundColor, inputVideoWidth, inputVideoHeight);
}

/**
 * Generate filter for solid color margins
 * Size-agnostic approach using relative scaling
 */
export function generateSolidMarginFilter(
    zoomFactor: number,
    backgroundColor: string,
    inputVideoWidth: number,
    inputVideoHeight: number
): string {
    // #RRGGBB only. The value lands in the filter graph as raw text, so a
    // color name or any other form is rejected rather than passed through.
    const padColor = `0x${assertHexColor(backgroundColor, 'backgroundColor').replace('#', '')}`;
    
    // Get social resolution from preset system
    const resolution = `${inputVideoWidth}x${inputVideoHeight}`;
    const { dimensions } = getPresetConfig(resolution, 'social-9x16');
    const socialWidth = dimensions.width;
    const socialHeight = dimensions.height;
    
    console.log(`🎬 Social filter using resolution: ${socialWidth}x${socialHeight} (from input: ${inputVideoWidth}x${inputVideoHeight})`);
    
    // Size-agnostic transformation to 9:16 aspect ratio
    // This approach works with any input dimensions
    const chainParts: string[] = [
        // Step 1: Scale video based on zoom factor while maintaining aspect ratio
        // The scale filter will automatically fit the video into 9:16 format
        `scale='if(gt(a,9/16),${socialWidth},-1)':'if(gt(a,9/16),-1,${socialHeight})'`,
        
        // Step 2: Apply zoom by scaling again
        `scale='iw*${zoomFactor}':'ih*${zoomFactor}'`,
        
        // Step 3: Pad to exact social resolution with colored margins, centering the video
        `pad=${socialWidth}:${socialHeight}:(ow-iw)/2:(oh-ih)/2:${padColor}`,
        
        // Step 4: Ensure widely compatible pixel format
        `format=yuv420p`,
        
        // Step 5: Force portrait sample and display aspect ratios
        `setsar=1`,
        `setdar=9/16`
    ];
    
    return chainParts.join(',');
}

/**
 * Generate filter for blurred background margins
 * Size-agnostic approach using relative scaling
 */
export function generateBlurredMarginFilter(
    zoomFactor: number,
    inputVideoWidth: number,
    inputVideoHeight: number
): string {
    // Get social resolution from preset system
    const resolution = `${inputVideoWidth}x${inputVideoHeight}`;
    const { dimensions } = getPresetConfig(resolution, 'social-9x16');
    const socialWidth = dimensions.width;
    const socialHeight = dimensions.height;
    
    console.log(`🎬 Blurred social filter using resolution: ${socialWidth}x${socialHeight} (from input: ${inputVideoWidth}x${inputVideoHeight})`);
    
    return [
        // Split input into two branches: one for background, one for foreground video
        'split=2[bg][video]',
        
        // Background branch: scale to fill social resolution, crop to exact frame, then blur
        `[bg]scale=${socialWidth}:${socialHeight}:force_original_aspect_ratio=increase,crop=${socialWidth}:${socialHeight},gblur=sigma=20[blurred]`,
        
        // Video branch: scale based on aspect ratio and zoom factor
        `[video]scale='if(gt(a,9/16),${socialWidth},-1)':'if(gt(a,9/16),-1,${socialHeight})',scale='iw*${zoomFactor}':'ih*${zoomFactor}'[scaled]`,
        
        // Composite: overlay sharp video on blurred background, centered
        `[blurred][scaled]overlay=(W-w)/2:(H-h)/2,setsar=1,setdar=9/16`
    ].join(';');
}

/**
 * Normalize utterance timestamps for concatenated highlight timeline
 * When utterances are concatenated, each segment becomes sequential in the output
 */
export function normalizeUtteranceTimestamps(utterances: Array<{
    text: string;
    startTimestamp: number;
    endTimestamp: number;
}>): Array<{
    text: string;
    normalizedStart: number;
    normalizedEnd: number;
    originalStart: number;
    originalEnd: number;
}> {
    let currentTime = 0;
    
    return utterances.map((utterance) => {
        const duration = utterance.endTimestamp - utterance.startTimestamp;
        const normalizedStart = currentTime;
        const normalizedEnd = currentTime + duration;
        
        // Update current time for next utterance
        currentTime = normalizedEnd;
        
        return {
            text: utterance.text,
            normalizedStart,
            normalizedEnd,
            originalStart: utterance.startTimestamp,
            originalEnd: utterance.endTimestamp
        };
    });
}

/**
 * Ask the origin how many bytes a file has, so both cached files and fresh downloads can
 * be checked against it.
 *
 * HEAD is tried first, then a single-byte ranged GET. The fallback matters because an
 * unanswered size question means a cached file cannot be validated, and an unvalidated
 * cache is how a truncated file becomes permanent — so it is worth a second, cheap ask
 * before giving up. Returns null only when neither probe yields a size.
 */
const getRemoteContentLength = async (url: string): Promise<number | null> => {
    try {
        const response = await fetch(url, { method: "HEAD" });
        if (response.ok) {
            const size = parseContentLength(response.headers.get("content-length"));
            if (size !== null) {
                return size;
            }
        }
    } catch (error) {
        console.warn(`⚠️ HEAD ${loggableUrl(url)} failed: ${errorMessage(error)}`);
    }

    // HEAD gave us nothing, so ask for one byte instead — the full length comes back in
    // Content-Range for a fraction of the transfer
    try {
        const response = await fetch(url, { headers: { Range: "bytes=0-0" } });
        try {
            if (response.status === 206) {
                return parseContentRangeTotal(response.headers.get("content-range"));
            }
            // The origin ignored the range and is offering the whole file. Its length still
            // answers the question, provided it describes the bytes we would actually store
            // — a content-encoded length describes the compressed form instead, and
            // checking a decompressed file against it would mismatch on every call.
            if (response.status === 200 && response.headers.get("content-encoding") === null) {
                return parseContentLength(response.headers.get("content-length"));
            }
        } finally {
            // Either way the body goes unread: it is the whole file whenever the origin
            // ignored the range, and we only ever wanted the headers
            await response.body?.cancel().catch(() => undefined);
        }
    } catch (error) {
        console.warn(`⚠️ Could not read size of ${loggableUrl(url)}: ${errorMessage(error)}`);
    }

    return null;
};

/** Pull the total length out of a `Content-Range: bytes 0-0/1234` header. */
const parseContentRangeTotal = (header: string | null): number | null => {
    if (header === null) {
        return null;
    }
    // An unsatisfied range reports the total as "*", which tells us nothing
    const total = header.split("/")[1];
    return total === undefined ? null : parseContentLength(total.trim());
};

const parseContentLength = (header: string | null): number | null => {
    // A blank header has to be rejected before Number(), which reads "" and " " as 0 and
    // would have us "verify" every download against a length of zero
    if (header === null || header.trim() === "") {
        return null;
    }
    const size = Number(header);
    return Number.isSafeInteger(size) && size >= 0 ? size : null;
};

/**
 * Where a downloaded URL is cached. The name is a digest of the whole URL,
 * never the URL's own file name: that name is caller-chosen, and it would let
 * one request overwrite another request's media, or the caption config, in
 * the data dir. The extension is kept when it is a plain one, for ffmpeg.
 */
export const downloadCachePath = (url: string): string => {
    const parsed = assertFetchableUrl(url);
    const ext = path.extname(parsed.pathname).toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : "";
    const digest = crypto.createHash("sha256").update(parsed.href).digest("hex").slice(0, 32);
    return path.join(dataDir, `${digest}${safeExt}`);
};

/**
 * Download a file from a URL.
 *
 * The body is streamed to a per-attempt `.part` file and renamed into place only once it
 * is complete, so a crash mid-download can never leave behind a truncated file that later
 * runs would mistake for a valid cache entry. Streaming also keeps memory flat: buffering
 * whole meeting videos once grew the process to 14 GiB and got it OOM-killed, which is
 * what produced such a truncated file in the first place.
 *
 * A cached file is reused only when its size matches the origin's; anything else is
 * re-downloaded.
 */
export const downloadFile = async (url: string): Promise<string> => {
    const fileName = downloadCachePath(url);

    // Reuse a cached file only when we can confirm it is complete
    let cachedSize: number | null = null;
    try {
        cachedSize = (await fs.promises.stat(fileName)).size;
    } catch (error) {
        // Not cached, fall through to the download below
    }
    if (cachedSize !== null) {
        const expectedSize = await getRemoteContentLength(url);
        if (expectedSize === null) {
            console.log(`File ${fileName} already exists (origin reported no size, cannot verify), skipping download`);
            return fileName;
        }
        if (cachedSize === expectedSize) {
            console.log(`File ${fileName} already exists, skipping download`);
            return fileName;
        }
        console.warn(
            `⚠️ Cached file ${fileName} is ${cachedSize} bytes but origin reports ${expectedSize}, re-downloading`,
        );
    }

    // A random suffix keeps concurrent downloads of the same url from sharing a temp file
    const partPath = `${fileName}.part-${Math.random().toString(36).substring(2, 15)}`;
    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }
        if (!response.body) {
            throw new Error("response had no body");
        }

        await pipeline(Readable.fromWeb(response.body as ReadableStream), fs.createWriteStream(partPath));

        const expectedSize = parseContentLength(response.headers.get("content-length"));
        const writtenSize = (await fs.promises.stat(partPath)).size;
        if (expectedSize !== null && writtenSize !== expectedSize) {
            throw new Error(`incomplete download: wrote ${writtenSize} bytes, expected ${expectedSize}`);
        }

        await fs.promises.rename(partPath, fileName);
        console.log(`Downloaded file ${loggableUrl(url)} to ${fileName}`);
        return fileName;
    } catch (error) {
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        throw new Error(`Failed to download ${loggableUrl(url)}: ${errorMessage(error)}`);
    }
};

/**
 * Bound the input read while retaining decoder preroll and segment order.
 */
export const planMediaRead = (segments: SplitMediaFileRequest["parts"][number]["segments"]) => {
    if (segments.length === 0) throw new Error('At least one media segment is required');
    for (const segment of segments) {
        const start = assertFiniteNumber(segment.startTimestamp, 'segment.startTimestamp');
        const end = assertFiniteNumber(segment.endTimestamp, 'segment.endTimestamp');
        if (start < 0 || end < start) {
            throw new Error('segment timestamps must satisfy 0 <= startTimestamp <= endTimestamp');
        }
    }
    // Retain a second of decoder warmup (notably AAC) and use an integer
    // origin to avoid shifting the video frame grid at fractional cuts.
    const start = Math.max(0, Math.floor(Math.min(...segments.map(s => s.startTimestamp))) - 1);
    const end = Math.max(...segments.map(s => s.endTimestamp));
    return { start, duration: end - start, segments: segments.map(s => ({
        startTimestamp: s.startTimestamp - start,
        endTimestamp: s.endTimestamp - start,
    })) };
};

export const getFileParts = async (
    filePath: string,
    segments: SplitMediaFileRequest["parts"][number]["segments"],
    type: MediaType,
    videoFilters?: string,
): Promise<string> => {
    // Creates a media file that consists of all the segments from the input file
    console.log(
        `Creating ${type} file part with ${segments.length} segments (${segments
            .map(s => `${s.startTimestamp} - ${s.endTimestamp}`)
            .join(", ")})...`,
    );
    const randomId = Math.random().toString(36).substring(2, 15);
    const outputExt = type === "audio" ? "mp3" : "mp4";
    const outputFilePath = path.join(dataDir, `${randomId}.${outputExt}`);

    // Input seeking avoids decoding hours of discarded frames before a short clip.
    // Accurate seek (FFmpeg's transcoding default) resets the input timeline;
    // keep trim/atrim relative to that origin and preserve the requested order.
    const read = planMediaRead(segments);
    segments = read.segments;

    const filterComplex = segments
        .map((segment, index) => {
            if (type === "audio") {
                return `[0:a]atrim=${segment.startTimestamp}:${segment.endTimestamp},asetpts=PTS-STARTPTS[a${index}];`;
            } else {
                return (
                    `[0:v]trim=${segment.startTimestamp}:${segment.endTimestamp},setpts=PTS-STARTPTS[v${index}];` +
                    `[0:a]atrim=${segment.startTimestamp}:${segment.endTimestamp},asetpts=PTS-STARTPTS[a${index}];`
                );
            }
        })
        .join("");

    let filterComplexConcat;
    let finalVideoOutput = "[outv]";
    let finalAudioOutput = "[outa]";
    
    if (type === "audio") {
        // Audio-only: concat directly to final output [outa]
        filterComplexConcat =
            segments.map((_, index) => `[a${index}]`).join("") + `concat=n=${segments.length}:v=0:a=1[outa]`;
    } else {
        // Video: concat to intermediate outputs [concatv][concata] for potential further processing
        filterComplexConcat =
            segments.map((_, index) => `[v${index}][a${index}]`).join("") +
            `concat=n=${segments.length}:v=1:a=1[concatv][concata]`;
        
        // Apply video filters if provided
        if (videoFilters && type === "video") {
            // Chain: [concatv] → video filters → [outv], audio passes through as [concata]
            filterComplexConcat += `;[concatv]${videoFilters}[outv]`;
            finalVideoOutput = "[outv]";
            finalAudioOutput = "[concata]";
        } else {
            // No filters: use intermediate concat outputs directly
            finalVideoOutput = "[concatv]";
            finalAudioOutput = "[concata]";
        }
    }

    // Build complete filter string
    const fullFilterComplex = `${filterComplex}${filterComplexConcat}`;
    
    // Write filter to temporary file to avoid command line argument length limits (E2BIG error)
    const filterScriptPath = path.join(dataDir, `${randomId}-filter.txt`);
    await fs.promises.writeFile(filterScriptPath, fullFilterComplex);
    
    // Log filter complexity metrics for monitoring
    const filterSizeKB = (fullFilterComplex.length / 1024).toFixed(2);
    const baseArgsSize = JSON.stringify(["-i", filePath, "-filter_complex_script", filterScriptPath]).length;
    console.log(`📊 Filter complexity: ${filterSizeKB} KB (${segments.length} segments, ${videoFilters ? 'with' : 'no'} video filters)`);
    console.log(`📏 Command args size: ${(baseArgsSize / 1024).toFixed(2)} KB (using filter script to avoid E2BIG)`);
    
    // Debug: Log first and last parts of filter to help diagnose issues
    console.log(`🔍 Filter preview (first 500 chars): ${fullFilterComplex.substring(0, 500)}...`);
    if (fullFilterComplex.length > 1000) {
        console.log(`🔍 Filter preview (last 500 chars): ...${fullFilterComplex.substring(fullFilterComplex.length - 500)}`);
    }
    console.log(`📁 Filter script written to: ${filterScriptPath}`);

    const args = [...(read.start > 0 ? ["-ss", String(read.start)] : []), "-t", String(read.duration),
        "-i", filePath, "-filter_complex_script", filterScriptPath];

    if (type === "audio") {
        args.push("-map", finalAudioOutput, "-c:a", "libmp3lame", "-b:a", "128k");
    } else {
        args.push("-map", finalVideoOutput, "-map", finalAudioOutput, "-c:v", "libx264", "-c:a", "aac");
    }

    args.push("-y", outputFilePath);

    const startedAt = Date.now();
    const ffmpegBin = ffmpegPath();
    console.log(`Executing ffmpeg command: ${ffmpegBin} ${args.join(" ")}`);

    return new Promise((resolve, reject) => {
        const ffmpegProcess = cp.spawn(ffmpegBin, args, {
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: childEnv(),
        });

        let stdoutData = "";
        let stderrData = "";

        ffmpegProcess.stdout.on("data", data => {
            stdoutData += data.toString();
        });

        ffmpegProcess.stderr.on("data", data => {
            stderrData += data.toString();
        });

        ffmpegProcess.on("close", code => {
            if (code === 0) {
                // Clean up filter script file on success
                try {
                    fs.unlinkSync(filterScriptPath);
                    console.log(`🧹 Cleaned up filter script: ${filterScriptPath}`);
                } catch (e) {
                    console.warn(`⚠️ Failed to clean up filter script ${filterScriptPath}:`, e);
                }
                console.log(`FFmpeg process completed successfully for output: ${outputFilePath} (${Date.now() - startedAt}ms, source window ${read.start}s + ${read.duration}s)`);
                resolve(outputFilePath);
            } else {
                // Keep filter script file on failure for debugging
                console.error(`FFmpeg process failed with code ${code}`);
                console.error(`🔍 Filter script preserved for debugging: ${filterScriptPath}`);
                console.error(`FFmpeg stdout (last 500 chars): ${stdoutData.slice(-500)}`);
                console.error(`FFmpeg stderr (last 2000 chars): ${stderrData.slice(-2000)}`);
                reject(new Error(`FFmpeg process exited with code ${code}`));
            }
        });

        ffmpegProcess.on("error", err => {
            // Keep filter script file on error for debugging
            console.error(`FFmpeg process error: ${err.message}`);
            console.error(`🔍 Filter script preserved for debugging: ${filterScriptPath}`);
            reject(err);
        });
    });
};

/**
 * Split media file and upload result to DigitalOcean Spaces
 */
export const splitAndUploadMedia = async (
    mediaUrl: string,
    type: MediaType,
    segments: SplitMediaFileRequest["parts"][number]["segments"],
    spacesPath: string,
    onProgress,
    videoFilters?: string,
) => {
    // Validate file extension
    const fileExt = path.extname(mediaUrl).toLowerCase();
    if (type === "audio" && fileExt !== ".mp3") {
        throw new Error("Audio files must be MP3 format");
    }
    if (type === "video" && fileExt !== ".mp4") {
        throw new Error("Video files must be MP4 format");
    }

    // Download the file
    onProgress("downloading", 10);
    const inputFile = await downloadFile(mediaUrl);

    // Split the media
    onProgress("splitting", 30);
    const outputFilePath = await getFileParts(inputFile, segments, type, videoFilters);

    // Upload to DO Spaces
    onProgress("uploading", 50);
    const uploadedUrls = await uploadToSpaces(
        {
            files: [outputFilePath],
            spacesPath: spacesPath || `${type}-parts`,
        },
        onProgress,
    );

    if (uploadedUrls.length !== 1) {
        throw new Error(`Expected 1 uploaded URL, got ${uploadedUrls.length}!`);
    }

    const uploadedUrl = uploadedUrls[0];

    // Calculate total duration
    const duration = segments.reduce((total, segment) => {
        return total + (segment.endTimestamp - segment.startTimestamp);
    }, 0);

    // Clean up temporary files
    try {
        fs.unlinkSync(outputFilePath);
    } catch (e) {
        console.warn("Failed to clean up temporary files:", e);
    }

    onProgress("complete", 100);

    return {
        url: uploadedUrl,
        duration,
        startTimestamp: segments[0].startTimestamp,
        endTimestamp: segments[segments.length - 1].endTimestamp,
    };
};

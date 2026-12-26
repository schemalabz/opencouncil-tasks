import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSpacesClient } from "../uploadToSpaces.js";
import { isSpacesUrl, spacesKeyForUrl, spacesPublicBase, spacesUrlForKey } from "./spacesUrl.js";

// Except for the spacesPublicBase and storage client blocks, every case injects `base`
// explicitly, so behavior does not depend on process.env.

const ORIGIN = "https://townhalls-gr.fra1.digitaloceanspaces.com";
const DEV_PROXY = "https://abc123.ngrok.app/dev/files/opencouncil-dev";

describe("isSpacesUrl", () => {
    it("matches a URL under the origin base", () => {
        expect(isSpacesUrl(`${ORIGIN}/uploads/a.mp4`, ORIGIN)).toBe(true);
    });

    it("matches a URL under a path-prefixed (dev proxy) base", () => {
        expect(isSpacesUrl(`${DEV_PROXY}/uploads/a.mp4`, DEV_PROXY)).toBe(true);
    });

    it("rejects a same-string-prefix but different host (path boundary)", () => {
        expect(isSpacesUrl(`${ORIGIN}.evil.com/uploads/a.mp4`, ORIGIN)).toBe(false);
    });

    it("rejects a sibling bucket that is a string superset (path boundary)", () => {
        const base = "https://x.app/dev/files/bucket";
        expect(isSpacesUrl("https://x.app/dev/files/bucket2/uploads/a.mp4", base)).toBe(false);
    });

    it("is false when no base is configured", () => {
        expect(isSpacesUrl(`${ORIGIN}/uploads/a.mp4`, undefined)).toBe(false);
    });
});

describe("spacesKeyForUrl", () => {
    it("origin base → key is the path under the base", () => {
        expect(spacesKeyForUrl(`${ORIGIN}/uploads/vrilissia.mp4`, ORIGIN)).toBe("uploads/vrilissia.mp4");
    });

    it("path-prefixed base → strips the prefix to the real key", () => {
        expect(spacesKeyForUrl(`${DEV_PROXY}/uploads/vrilissia.mp4`, DEV_PROXY)).toBe("uploads/vrilissia.mp4");
    });

    it("strips a query string", () => {
        expect(spacesKeyForUrl(`${ORIGIN}/uploads/a.mp4?X-Amz-Signature=xyz`, ORIGIN)).toBe("uploads/a.mp4");
    });

    it("percent-decodes the key", () => {
        expect(spacesKeyForUrl(`${ORIGIN}/uploads/my%20file.mp4`, ORIGIN)).toBe("uploads/my file.mp4");
    });

    it("throws when base is not configured", () => {
        expect(() => spacesKeyForUrl(`${ORIGIN}/uploads/a.mp4`, undefined)).toThrow(/refusing/);
    });

    it("throws for a foreign URL rather than guessing a key in our bucket", () => {
        // Guessing "uploads/a.mp4" here would let a URL we do not own address one of our
        // objects — and overwriteSpacesObject writes to whatever key it is handed.
        expect(() => spacesKeyForUrl("https://someone-else.com/uploads/a.mp4", ORIGIN)).toThrow(/refusing/);
    });

    it("throws for a string-prefix sibling bucket (path boundary)", () => {
        const base = "https://x.app/dev/files/bucket";
        // A buggy string-slice would yield the key "2/uploads/a.mp4" in the wrong bucket.
        expect(() => spacesKeyForUrl("https://x.app/dev/files/bucket2/uploads/a.mp4", base)).toThrow(/refusing/);
    });

    it("throws when the URL resolves to an empty key", () => {
        expect(() => spacesKeyForUrl(`${ORIGIN}/`, ORIGIN)).toThrow();
    });
});

describe("spacesPublicBase", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("derives the virtual-hosted origin from bucket + endpoint", () => {
        process.env.DO_SPACES_BUCKET = "townhalls-gr";
        process.env.DO_SPACES_ENDPOINT = "https://fra1.digitaloceanspaces.com";
        expect(spacesPublicBase()).toBe(ORIGIN);
    });

    it("has the bucket in the path on the shared storage of the previews", () => {
        process.env.DO_SPACES_BUCKET = "opencouncil-tasks-pr-7";
        process.env.DO_SPACES_ENDPOINT = "https://storage.opencouncil.dev";
        process.env.DO_SPACES_PATH_STYLE = "true";
        const url = "https://storage.opencouncil.dev/opencouncil-tasks-pr-7/audio/a.mp3";
        expect(spacesUrlForKey("audio/a.mp3")).toBe(url);
        expect(spacesKeyForUrl(url)).toBe("audio/a.mp3");
        expect(isSpacesUrl("https://storage.opencouncil.dev/opencouncil-tasks-pr-70/audio/a.mp3")).toBe(false);
    });

    it("derives the dev proxy base from PUBLIC_URL when the storage is local", () => {
        // A local storage is not publicly reachable, so objects are addressed through this app.
        process.env.DO_SPACES_BUCKET = "opencouncil-dev";
        process.env.DO_SPACES_ENDPOINT = "http://localhost:9100";
        process.env.PUBLIC_URL = "https://abc123.ngrok.app";
        expect(spacesPublicBase()).toBe(DEV_PROXY);
    });

    it("is undefined when the bucket or endpoint is not configured", () => {
        delete process.env.DO_SPACES_BUCKET;
        process.env.DO_SPACES_ENDPOINT = "https://fra1.digitaloceanspaces.com";
        expect(spacesPublicBase()).toBeUndefined();
    });
});

describe("spacesUrlForKey", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("builds `${base}/${key}`", () => {
        expect(spacesUrlForKey("uploads/a.mp4", ORIGIN)).toBe(`${ORIGIN}/uploads/a.mp4`);
    });

    it("throws rather than emitting an `undefined/...` URL when unconfigured", () => {
        // Passing undefined falls through to the default parameter, which reads
        // process.env — so the env has to be cleared for this to mean anything.
        delete process.env.DO_SPACES_BUCKET;
        delete process.env.DO_SPACES_ENDPOINT;
        expect(() => spacesUrlForKey("uploads/a.mp4", undefined)).toThrow(/DO_SPACES_BUCKET/);
    });

    it("round-trips with spacesKeyForUrl (build then parse returns the key)", () => {
        const key = "uploads/vrilissia_jul22.mp4";
        expect(spacesKeyForUrl(spacesUrlForKey(key, DEV_PROXY), DEV_PROXY)).toBe(key);
    });
});

describe("the storage client and the public address", () => {
    const KEY = "audio/a.mp3";

    // Signing builds the address that the client sends to, and sends nothing.
    const clientUrl = (bucket: string) =>
        createSpacesClient().getSignedUrl("putObject", { Bucket: bucket, Key: KEY }).split("?")[0];

    beforeEach(() => {
        vi.stubEnv("DO_SPACES_KEY", "k");
        vi.stubEnv("DO_SPACES_SECRET", "s");
    });
    afterEach(() => vi.unstubAllEnvs());

    // The literal address matters: the client and the public address read the same flag, so a
    // wrong reading of it moves both and they still agree.
    it.each([
        {
            storage: "Spaces with no flag",
            endpoint: "https://fra1.digitaloceanspaces.com",
            bucket: "townhalls-gr",
            flag: undefined,
            url: `${ORIGIN}/${KEY}`,
        },
        {
            storage: "Spaces with the flag set to false",
            endpoint: "https://fra1.digitaloceanspaces.com",
            bucket: "townhalls-gr",
            flag: "false",
            url: `${ORIGIN}/${KEY}`,
        },
        {
            storage: "the shared storage of the previews",
            endpoint: "https://storage.opencouncil.dev",
            bucket: "opencouncil-tasks-pr-7",
            flag: "true",
            url: `https://storage.opencouncil.dev/opencouncil-tasks-pr-7/${KEY}`,
        },
    ])("are the same on $storage", ({ endpoint, bucket, flag, url }) => {
        vi.stubEnv("DO_SPACES_ENDPOINT", endpoint);
        vi.stubEnv("DO_SPACES_BUCKET", bucket);
        vi.stubEnv("DO_SPACES_PATH_STYLE", flag);
        expect(clientUrl(bucket)).toBe(url);
        expect(spacesUrlForKey(KEY)).toBe(url);
    });

    it("name the same bucket and key on a local storage, whose files this app serves", () => {
        vi.stubEnv("DO_SPACES_ENDPOINT", "http://localhost:9100");
        vi.stubEnv("DO_SPACES_BUCKET", "opencouncil-dev");
        vi.stubEnv("DO_SPACES_PATH_STYLE", undefined);
        vi.stubEnv("PUBLIC_URL", "https://abc123.ngrok.app");
        expect(clientUrl("opencouncil-dev")).toBe(`http://localhost:9100/opencouncil-dev/${KEY}`);
        expect(spacesUrlForKey(KEY)).toBe(`${DEV_PROXY}/${KEY}`);
    });
});

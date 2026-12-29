import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { format } from "node:util";
import { geocodeInRegion, geocodeLocation } from "./geocode.js";
import { newTaskControl, runWithTaskControl } from "./taskControl.js";

const mockedFetch = vi.fn<typeof fetch>();

function jsonResponse(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

/** Google's shape for a resolved address. `types` drives the country guard. */
function okResponse(types: string[] = ["route"], lat = 37.9838, lng = 23.7275) {
    return jsonResponse({
        status: "OK",
        results: [{ types, geometry: { location: { lat, lng } } }],
    });
}

/** The console.error lines as they are printed. */
function errorLog() {
    return vi.mocked(console.error).mock.calls.map(args => format(...args)).join("\n");
}

/** The query parameters handed to the Google Geocoding API on the last call. */
function lastParams() {
    expect(mockedFetch).toHaveBeenCalledOnce();
    return Object.fromEntries(new URL(String(mockedFetch.mock.calls.at(-1)?.[0])).searchParams);
}

describe("geocodeLocation", () => {
    beforeEach(() => {
        // resetAllMocks, not clearAllMocks: the latter keeps implementations, so
        // a test added below would inherit the previous one's mocked outcome.
        vi.resetAllMocks();
        vi.stubGlobal("fetch", mockedFetch);
        vi.spyOn(console, "warn").mockImplementation(() => { });
        vi.spyOn(console, "error").mockImplementation(() => { });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("restricts results with a components filter instead of appending the country to the address", async () => {
        mockedFetch.mockResolvedValue(okResponse());

        await geocodeLocation("Rue de la République, Lyon", "FR");

        // The country must not leak into the address string: appending it only
        // hints, and lets Google snap an unresolvable address to that country.
        expect(lastParams().address).toBe("Rue de la République, Lyon");
        expect(lastParams().components).toBe("country:FR");
    });

    it("defaults to Greece when no country is given", async () => {
        mockedFetch.mockResolvedValue(okResponse());

        await geocodeLocation("Πλατεία Συντάγματος, Αθήνα");

        expect(lastParams().components).toBe("country:GR");
    });

    it("returns the coordinates of the first result", async () => {
        mockedFetch.mockResolvedValue(okResponse());

        await expect(geocodeLocation("Πλατεία Συντάγματος, Αθήνα")).resolves.toEqual({
            lat: 37.9838,
            lng: 23.7275,
        });
    });

    it("discards a country-level result — the address is not in that country", async () => {
        // What Google actually returns for an out-of-country address under a
        // components filter: OK, with the country itself at its centroid.
        mockedFetch.mockResolvedValue(okResponse(["country", "political"], 39.074, 21.824));

        await expect(geocodeLocation("Rue de la République, Lyon", "GR")).resolves.toBeNull();
    });

    it("keeps a locality-level result — villages legitimately resolve to one", async () => {
        mockedFetch.mockResolvedValue(okResponse(["locality", "political"]));

        await expect(geocodeLocation("Ζεμενό, Κόρινθος", "GR")).resolves.toEqual({
            lat: 37.9838,
            lng: 23.7275,
        });
    });

    it("returns null on ZERO_RESULTS", async () => {
        mockedFetch.mockResolvedValue(jsonResponse({ status: "ZERO_RESULTS", results: [] }));

        await expect(geocodeLocation("Knez Mihailova, Beograd", "RS")).resolves.toBeNull();
        expect(lastParams().components).toBe("country:RS");
    });

    it("returns null when the request throws, and logs the reason without the request", async () => {
        vi.stubEnv("GOOGLE_API_KEY", "AIzaSECRETKEY");
        // What fetch throws for a refused connection: the reason is only in the cause.
        mockedFetch.mockRejectedValue(new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:443") }));

        await expect(geocodeLocation("anywhere")).resolves.toBeNull();
        expect(errorLog()).toBe("Error geocoding location: fetch failed (connect ECONNREFUSED 127.0.0.1:443)");
    });

    it("returns null on an HTTP error, and keeps the API key out of the log", async () => {
        vi.stubEnv("GOOGLE_API_KEY", "AIzaSECRETKEY");
        mockedFetch.mockResolvedValue(jsonResponse({ error_message: "denied" }, 403));

        await expect(geocodeLocation("anywhere")).resolves.toBeNull();
        expect(lastParams().key).toBe("AIzaSECRETKEY");
        expect(errorLog()).toBe("Geocoding answered HTTP 403");
    });
});

describe("geocodeInRegion", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.stubGlobal("fetch", mockedFetch);
        vi.spyOn(console, "warn").mockImplementation(() => { });
        vi.spyOn(console, "error").mockImplementation(() => { });
    });

    /** The address of each call to the Google Geocoding API. */
    function askedAddresses() {
        return mockedFetch.mock.calls.map(call => new URL(String(call[0])).searchParams.get("address"));
    }

    /** Answers each address with its own point. An address that is not in the table has no result. */
    function answer(points: Record<string, [number, number]>) {
        mockedFetch.mockImplementation(async (url) => {
            const point = points[new URL(String(url)).searchParams.get("address") ?? ""];
            return point ? okResponse(["route"], point[0], point[1]) : jsonResponse({ status: "ZERO_RESULTS", results: [] });
        });
    }

    it("asks for the place and then the name of the region, and returns its point", async () => {
        answer({ "Οδός Κύπρου 12, Λάρισα, Θεσσαλία": [39.639, 22.419], "Θεσσαλία": [39.5, 22.0] });

        await expect(geocodeInRegion("Οδός Κύπρου 12, Λάρισα", "Θεσσαλία", "GR")).resolves.toEqual({ lat: 39.639, lng: 22.419 });
    });

    it("discards a place that gets the point of the region itself", async () => {
        answer({ "Πλατεία Ανύπαρκτη, Ήπειρος": [39.6, 20.8], "Ήπειρος": [39.6, 20.8] });

        await expect(geocodeInRegion("Πλατεία Ανύπαρκτη", "Ήπειρος", "GR")).resolves.toBeNull();
    });

    it("asks for the point of a region once for many places", async () => {
        answer({ "Α, Κρήτη": [35.1, 24.1], "Β, Κρήτη": [35.2, 24.2], "Κρήτη": [35.3, 24.9] });

        await geocodeInRegion("Α", "Κρήτη", "GR");
        await geocodeInRegion("Β", "Κρήτη", "GR");

        expect(askedAddresses().filter(address => address === "Κρήτη")).toHaveLength(1);
    });

    it("keeps the place when the geocoder has no answer for the region alone, and asks again next time", async () => {
        answer({ "Α, Πελοπόννησος": [37.5, 22.3] });

        await expect(geocodeInRegion("Α", "Πελοπόννησος", "GR")).resolves.toEqual({ lat: 37.5, lng: 22.3 });
        await geocodeInRegion("Α", "Πελοπόννησος", "GR");

        expect(askedAddresses().filter(address => address === "Πελοπόννησος")).toHaveLength(2);
    });

    it("asks nothing about the region when the place has no result", async () => {
        answer({});

        await expect(geocodeInRegion("Α", "Δυτική Ελλάδα", "GR")).resolves.toBeNull();
        expect(mockedFetch).toHaveBeenCalledOnce();
    });
});

describe("a cancelled task", () => {
    /** A fetch that answers when the test says so, and rejects when its signal aborts. */
    const pending: Array<{ address: string; answer: (response: Response) => void }> = [];
    beforeEach(() => {
        pending.length = 0;
        vi.stubGlobal("fetch", (url: string, init?: RequestInit) => new Promise<Response>((answer, reject) => {
            pending.push({ address: new URL(url).searchParams.get("address")!, answer });
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }));
        vi.spyOn(console, "warn").mockImplementation(() => { });
        vi.spyOn(console, "error").mockImplementation(() => { });
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it("does not end the lookup of a region that another task waits for", async () => {
        const [first, second] = [newTaskControl("a"), newTaskControl("b")];
        const lookup = (control: ReturnType<typeof newTaskControl>, place: string) =>
            runWithTaskControl(control, () => geocodeInRegion(place, "Region of the cancel test"));
        const cancelled = lookup(first, "Place A");
        pending[0].answer(okResponse(["route"], 1, 1));
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        const kept = lookup(second, "Place B");
        pending[2].answer(okResponse(["route"], 2, 2));
        await new Promise(resolve => setTimeout(resolve, 20));

        first.cancel.abort();
        await expect(cancelled).rejects.toMatchObject({ name: "TaskCancelledError" });
        pending[1].answer(okResponse(["administrative_area_level_1"], 3, 3));

        await expect(kept).resolves.toEqual({ lat: 2, lng: 2 });
        expect(pending.map(request => request.address)).toEqual(["Place A, Region of the cancel test", "Region of the cancel test", "Place B, Region of the cancel test"]);
    });
});

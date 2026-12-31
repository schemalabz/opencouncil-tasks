import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { format } from "node:util";
import type { Decision } from '@schemalabs/diavgeia-cli';
import type { PollDecisionsRequest } from "../types.js";

// Mock diavgeia-cli
const { mockSearchAll, mockDecision, mockOrganization, MockDiavgeiaError, NO_USAGE_MOCK } = vi.hoisted(() => {
    class MockDiavgeiaError extends Error {
        constructor(public readonly status: number) { super(`HTTP ${status}`); }
    }
    return {
        mockSearchAll: vi.fn(),
        mockDecision: vi.fn(),
        mockOrganization: vi.fn(),
        MockDiavgeiaError,
        NO_USAGE_MOCK: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    };
});
vi.mock('@schemalabs/diavgeia-cli', () => ({
    Diavgeia: vi.fn(() => ({ searchAll: mockSearchAll, decision: mockDecision, organization: mockOrganization })),
    DiavgeiaError: MockDiavgeiaError,
    msToISODate: (ms: number) => new Date(ms).toISOString().split('T')[0],
}));

// Mock aiChat + usage helpers
// Only the model call is replaced. The usage helpers are pure, and a copy of
// them here would drift from the ones the task actually runs.
vi.mock("../lib/ai.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../lib/ai.js")>(),
    aiChat: vi.fn(async () => ({ result: { matches: [], reassignments: [], unmatched: [] }, usage: NO_USAGE_MOCK })),
    NO_USAGE: NO_USAGE_MOCK,
}));

// Mock extractionPipeline (extraction is tested separately)
vi.mock("./utils/extractionPipeline.js", () => ({
    extractDecisionsFromPdfs: vi.fn(async () => ({
        decisions: [], warnings: [], usage: NO_USAGE_MOCK,
    })),
}));

// Mock the phase-0 reader (reading is tested separately). no_meeting_date
// routes every candidate to the fallback pool, so matching behaves exactly
// as it did pre-partitioning — which is what these tests assert.
vi.mock("./utils/readDecisionDocument.js", () => ({
    readDecisionDocument: vi.fn(async () => ({
        result: { meetingDate: null, decisionNumber: null },
        usage: NO_USAGE_MOCK,
        fromCache: false,
    })),
}));

import { aiChat } from "../lib/ai.js";
import { extractDecisionsFromPdfs } from "./utils/extractionPipeline.js";
import { readDecisionDocument } from "./utils/readDecisionDocument.js";
import { pollDecisions } from "./pollDecisions.js";
import { startTask } from "../lib/cancelFixtures.js";
import { configureSinks, runWithTelemetry } from "../lib/telemetry/telemetry.js";

const mockAiChat = vi.mocked(aiChat);
const mockReadDecision = vi.mocked(readDecisionDocument);
const mockExtractDecisions = vi.mocked(extractDecisionsFromPdfs);
const noopProgress = vi.fn();
const noUsage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, service_tier: null, inference_geo: null, output_tokens_details: null };

async function* asyncIter<T>(items: T[]): AsyncIterable<T> {
    for (const item of items) yield item;
}

function makeDecision(overrides: Partial<Decision> & { ada: string; subject: string }): Decision {
    return {
        protocolNumber: "1/2025",
        issueDate: 1736899200000,        // 2025-01-15
        publishTimestamp: 1736985600000,  // 2025-01-16
        submissionTimestamp: 1736985600000,
        decisionTypeId: "Β.2.2",
        thematicCategoryIds: [],
        organizationId: "6104",
        unitIds: [],
        signerIds: [],
        extraFieldValues: {},
        status: 'PUBLISHED',
        versionId: 'v1',
        correctedVersionId: null,
        documentUrl: `https://diavgeia.gov.gr/doc/${overrides.ada}`,
        documentChecksum: null,
        url: `https://diavgeia.gov.gr/decision/view/${overrides.ada}`,
        attachments: [],
        privateData: false,
        ...overrides,
    };
}

function makeRequest(overrides: Partial<PollDecisionsRequest> = {}): PollDecisionsRequest {
    return {
        callbackUrl: "http://localhost/api/taskStatuses/task-1",
        meetingDate: "2025-01-10",
        diavgeiaUid: "6104",
        people: [],
        subjects: [],
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // Extraction is env-gated (default off); most tests exercise the full
    // pipeline, so enable it here and override in the gate tests below.
    vi.stubEnv('DECISION_EXTRACTION_ENABLED', 'true');
    mockSearchAll.mockReturnValue(asyncIter([]));
    // Default: resolver returns empty results
    mockAiChat.mockResolvedValue({ result: { matches: [], reassignments: [], unmatched: [] }, usage: noUsage });
});

describe("pollDecisions - resolver matching", () => {
    it("linked subjects are excluded from matching, resolver not called", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    {
                        subjectId: "subA",
                        name: "Έγκριση προϋπολογισμού 2025",
                        agendaItemIndex: 1,
                        existingDecision: { ada: "ADA-D1", decisionTitle: "Έγκριση προϋπολογισμού 2025", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-D1" },
                    },
                ],
            }),
            noopProgress,
        );

        expect(result.matches).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.reassignments).toHaveLength(0);
        expect(mockAiChat).not.toHaveBeenCalled();
    });

    it("resolver matches unlinked subjects to decisions", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });
        const D2 = makeDecision({
            ada: "ADA-D2",
            subject: "Τροποποίηση κανονισμού λειτουργίας",
            protocolNumber: "2/2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1, D2]));

        // Resolver returns a match for the unlinked subject
        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subB", ada: "ADA-D2", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    {
                        subjectId: "subA",
                        name: "Έγκριση προϋπολογισμού 2025",
                        agendaItemIndex: 1,
                        existingDecision: { ada: "ADA-D1", decisionTitle: "Έγκριση προϋπολογισμού 2025", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-D1" },
                    },
                    { subjectId: "subB", name: "Τροποποίηση κανονισμού λειτουργίας", agendaItemIndex: 2 },
                ],
            }),
            noopProgress,
        );

        const matchB = result.matches.find(m => m.subjectId === "subB");
        expect(matchB).toBeDefined();
        expect(matchB!.ada).toBe("ADA-D2");
        expect(result.reassignments).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(0);
    });

    it("resolver leaves subjects unmatched with reasoning", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [],
                reassignments: [],
                unmatched: [{ subjectId: "subA", reasoning: "No decision matches this subject" }],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    { subjectId: "subA", name: "Κάτι εντελώς διαφορετικό", agendaItemIndex: 1 },
                ],
            }),
            noopProgress,
        );

        expect(result.matches).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(1);
        expect(result.unmatchedSubjects[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects[0].reason).toBe("No decision matches this subject");
    });

    it("subjects not mentioned by resolver are added to unmatched", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        // Resolver doesn't mention subA at all (not in matches nor unmatched)
        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    { subjectId: "subA", name: "Κάτι εντελώς διαφορετικό", agendaItemIndex: 1 },
                ],
            }),
            noopProgress,
        );

        expect(result.matches).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(1);
        expect(result.unmatchedSubjects[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects[0].reason).toBe("Not mentioned in resolver output");
    });
});

describe("pollDecisions - reassignments removed", () => {
    it("never moves confirmed links: reassignments are always empty", async () => {
        const D1 = makeDecision({ ada: "ADA-D1", subject: "Έγκριση προϋπολογισμού 2025" });
        const D2 = makeDecision({ ada: "ADA-D2", subject: "Τροποποίηση κανονισμού λειτουργίας" });
        mockSearchAll.mockReturnValue(asyncIter([D1, D2]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subB", ada: "ADA-D2", confidence: "high", reasoning: "Title matches" }],
                unmatched: [],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    {
                        subjectId: "subA",
                        name: "Έγκριση προϋπολογισμού 2025",
                        agendaItemIndex: 1,
                        existingDecision: { ada: "ADA-D1", decisionTitle: "Έγκριση προϋπολογισμού 2025", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-D1" },
                    },
                    { subjectId: "subB", name: "Τροποποίηση κανονισμού λειτουργίας", agendaItemIndex: 2 },
                ],
            }),
            noopProgress,
        );

        // The linked subject keeps its decision; the pipeline proposes nothing else for it.
        expect(result.reassignments).toEqual([]);
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].subjectId).toBe("subB");
        expect(result.matches[0].ada).toBe("ADA-D2");
    });
});

describe("pollDecisions - resolver edge cases", () => {
    it("works with no unlinked subjects (resolver skipped)", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });
        const D2 = makeDecision({
            ada: "ADA-D2",
            subject: "Τροποποίηση κανονισμού",
            protocolNumber: "2/2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1, D2]));

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    {
                        subjectId: "subA",
                        name: "Έγκριση προϋπολογισμού 2025",
                        agendaItemIndex: 1,
                        existingDecision: { ada: "ADA-D1", decisionTitle: "Έγκριση προϋπολογισμού 2025", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-D1" },
                    },
                    {
                        subjectId: "subB",
                        name: "Τροποποίηση κανονισμού",
                        agendaItemIndex: 2,
                        existingDecision: { ada: "ADA-D2", decisionTitle: "Τροποποίηση κανονισμού", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-D2" },
                    },
                ],
            }),
            noopProgress,
        );

        expect(result.matches).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.reassignments).toHaveLength(0);
        expect(mockAiChat).not.toHaveBeenCalled();
    });

    it("works with no decisions fetched (resolver skipped)", async () => {
        mockSearchAll.mockReturnValue(asyncIter([]));

        const result = await pollDecisions(
            makeRequest({
                subjects: [
                    { subjectId: "subA", name: "Έγκριση προϋπολογισμού 2025", agendaItemIndex: 1 },
                ],
            }),
            noopProgress,
        );

        // No candidates — the resolver call is skipped entirely.
        expect(mockAiChat).not.toHaveBeenCalled();
        expect(result.matches).toHaveLength(0);
        expect(result.unmatchedSubjects).toHaveLength(1);
        expect(result.unmatchedSubjects[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects[0].reason).toContain("No decisions available");
    });
});

describe("pollDecisions - subjectInfo warnings", () => {
    const people = [{ id: "person1", name: "Test Person" }];

    it("emits warning but preserves match when PDF subject number mismatches agendaItemIndex", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [{
                subjectId: "subA",
                excerpt: "test",
                references: "",
                incomplete: false,
                rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] },
                mayorPresent: null,
                presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null,
                attendanceChanges: [],
                voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                voteResult: null,
                voteDetails: [],
                unmatchedMembers: [], nameMatches: [],
                subjectInfo: { number: 5, isOutOfAgenda: false },
                warnings: [],
            }],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "subA", name: "Έγκριση προϋπολογισμού 2025", agendaItemIndex: 3 },
                ],
            }),
            noopProgress,
        );

        // Match preserved — mismatch emitted as warning only
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.extractions?.warnings.length).toBeGreaterThan(0);
        expect(result.extractions?.warnings[0]).toContain("subjectInfo mismatch");
    });

    it("emits warning but preserves match for number mismatch (no cascade)", async () => {
        // D1 matches subA by title, but PDF says it's subject #5, not #3.
        // Previously this would cascade into re-matching; now it stays with subA.
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έγκριση προϋπολογισμού 2025",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [{ subjectId: "subB", reasoning: "No matching decision" }],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [{
                subjectId: "subA",
                excerpt: "test",
                references: "",
                incomplete: false,
                rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] },
                mayorPresent: null,
                presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null,
                attendanceChanges: [],
                voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                voteResult: null,
                voteDetails: [],
                unmatchedMembers: [], nameMatches: [],
                subjectInfo: { number: 5, isOutOfAgenda: false },
                warnings: [],
            }],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "subA", name: "Έγκριση προϋπολογισμού 2025", agendaItemIndex: 3 },
                    { subjectId: "subB", name: "Θέμα 5ο", agendaItemIndex: 5 },
                ],
            }),
            noopProgress,
        );

        // subA match preserved — no cascade re-matching
        expect(result.matches.find(m => m.subjectId === "subA")).toBeDefined();
        expect(result.extractions?.warnings.some(w => w.includes("subjectInfo mismatch"))).toBe(true);
    });

    it("keeps match for outOfAgenda subject when PDF says isOutOfAgenda: true (no warning)", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έκτακτο θέμα",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [{
                subjectId: "subA",
                excerpt: "test",
                references: "",
                incomplete: false,
                rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] },
                mayorPresent: null,
                presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null,
                attendanceChanges: [],
                voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                voteResult: null,
                voteDetails: [],
                unmatchedMembers: [], nameMatches: [],
                subjectInfo: { number: 2, isOutOfAgenda: true },
                warnings: [],
            }],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "subA", name: "Έκτακτο θέμα", agendaItemIndex: null },
                ],
            }),
            noopProgress,
        );

        // Match kept — outOfAgenda consistent, no warning
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.extractions?.warnings).toHaveLength(0);
    });

    it("emits warning but preserves match when outOfAgenda subject PDF says regular item", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Έκτακτο θέμα",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [{
                subjectId: "subA",
                excerpt: "test",
                references: "",
                incomplete: false,
                rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] },
                mayorPresent: null,
                presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null,
                attendanceChanges: [],
                voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                voteResult: null,
                voteDetails: [],
                unmatchedMembers: [], nameMatches: [],
                subjectInfo: { number: 3, isOutOfAgenda: false },
                warnings: [],
            }],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "subA", name: "Έκτακτο θέμα", agendaItemIndex: null },
                ],
            }),
            noopProgress,
        );

        // Match preserved — warning emitted instead of discard
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.extractions?.warnings.some(w => w.includes("subjectInfo mismatch"))).toBe(true);
    });

    it("emits warning but preserves match when regular subject PDF says out-of-agenda", async () => {
        const D1 = makeDecision({
            ada: "ADA-D1",
            subject: "Θέμα 3ο",
        });

        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [{
                subjectId: "subA",
                excerpt: "test",
                references: "",
                incomplete: false,
                rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] },
                mayorPresent: null,
                presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null,
                attendanceChanges: [],
                voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                voteResult: null,
                voteDetails: [],
                unmatchedMembers: [], nameMatches: [],
                subjectInfo: { number: 1, isOutOfAgenda: true },
                warnings: [],
            }],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "subA", name: "Θέμα 3ο", agendaItemIndex: 3 },
                ],
            }),
            noopProgress,
        );

        // Match preserved — warning emitted instead of discard
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].subjectId).toBe("subA");
        expect(result.unmatchedSubjects).toHaveLength(0);
        expect(result.extractions?.warnings.some(w => w.includes("subjectInfo mismatch"))).toBe(true);
    });

    it("emits per-subject warnings for cascading mismatches without re-matching", async () => {
        // Previously, similar titles caused cascading re-assignments.
        // Now, all matches are preserved and each mismatch emits an independent warning.
        const D1 = makeDecision({ ada: "ADA-D1", subject: "Διαγραφή οφειλών ΤΑΠ Α" });
        const D2 = makeDecision({ ada: "ADA-D2", subject: "Διαγραφή οφειλών ΤΑΠ Β" });
        const D3 = makeDecision({ ada: "ADA-D3", subject: "Διαγραφή οφειλών ΤΑΠ Γ" });

        mockSearchAll.mockReturnValue(asyncIter([D1, D2, D3]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [
                    { subjectId: "sub6", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" },
                    { subjectId: "sub7", ada: "ADA-D2", confidence: "high", reasoning: "Title matches" },
                    { subjectId: "sub8", ada: "ADA-D3", confidence: "high", reasoning: "Title matches" },
                ],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });

        mockExtractDecisions.mockResolvedValueOnce({
            decisions: [
                {
                    subjectId: "sub6", excerpt: "", references: "",
                    incomplete: false, rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] }, mayorPresent: null, presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null, attendanceChanges: [],
                    voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                    voteResult: null, voteDetails: [], unmatchedMembers: [], nameMatches: [],
                    subjectInfo: { number: 7, isOutOfAgenda: false }, warnings: [],
                },
                {
                    subjectId: "sub7", excerpt: "", references: "",
                    incomplete: false, rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] }, mayorPresent: null, presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null, attendanceChanges: [],
                    voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                    voteResult: null, voteDetails: [], unmatchedMembers: [], nameMatches: [],
                    subjectInfo: { number: 8, isOutOfAgenda: false }, warnings: [],
                },
                {
                    subjectId: "sub8", excerpt: "", references: "",
                    incomplete: false, rollCall: { layout: 'present_and_absent' as const, composition: [], present: [], absent: [], presentIds: [], absentIds: [] }, mayorPresent: null, presidedBy: null, actingSecretary: null, subjectHeading: '', decisionAttendance: null, attendanceChanges: [],
                    voteTally: { FOR: null, AGAINST: null, ABSTAIN: null, PRESENT: null, DID_NOT_VOTE: null },
                    voteResult: null, voteDetails: [], unmatchedMembers: [], nameMatches: [],
                    subjectInfo: { number: 9, isOutOfAgenda: false }, warnings: [],
                },
            ],
            warnings: [],
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                people,
                subjects: [
                    { subjectId: "sub6", name: "Διαγραφή οφειλών ΤΑΠ Α", agendaItemIndex: 6 },
                    { subjectId: "sub7", name: "Διαγραφή οφειλών ΤΑΠ Β", agendaItemIndex: 7 },
                    { subjectId: "sub8", name: "Διαγραφή οφειλών ΤΑΠ Γ", agendaItemIndex: 8 },
                ],
            }),
            noopProgress,
        );

        // All matches preserved — no cascade re-matching
        const matchedIds = result.matches.map(m => m.subjectId);
        expect(matchedIds).toContain("sub6");
        expect(matchedIds).toContain("sub7");
        expect(matchedIds).toContain("sub8");
        expect(result.unmatchedSubjects).toHaveLength(0);

        // Three warnings emitted — one per mismatch
        expect(result.extractions?.warnings.filter(w => w.includes("subjectInfo mismatch"))).toHaveLength(3);
    });
});

describe("pollDecisions - knownDecisions handshake", () => {
    it("echoes a known decision without re-reading it", async () => {
        const D1 = makeDecision({ ada: "ADA-K", subject: "Έγκριση προϋπολογισμού 2025" });
        mockSearchAll.mockReturnValue(asyncIter([D1]));

        const result = await pollDecisions(
            makeRequest({
                subjects: [{ subjectId: "subA", name: "Κάτι εντελώς διαφορετικό", agendaItemIndex: 1 }],
                knownDecisions: [{ ada: "ADA-K", meetingDate: "2025-01-10", readStatus: "ok" }],
            }),
            noopProgress,
        );

        // Never pay twice: the stored reading is echoed, no model call
        expect(mockReadDecision).not.toHaveBeenCalled();
        expect(result.decisions).toHaveLength(1);
        expect(result.decisions![0]).toMatchObject({
            ada: "ADA-K",
            fromKnown: true,
            readStatus: "ok",
            meetingDate: "2025-01-10",
        });
    });

    it("retries a known decision marked unread", async () => {
        const D1 = makeDecision({ ada: "ADA-K", subject: "Έγκριση προϋπολογισμού 2025" });
        mockSearchAll.mockReturnValue(asyncIter([D1]));

        const result = await pollDecisions(
            makeRequest({
                subjects: [{ subjectId: "subA", name: "Κάτι εντελώς διαφορετικό", agendaItemIndex: 1 }],
                knownDecisions: [{ ada: "ADA-K", meetingDate: null, readStatus: "unread" }],
            }),
            noopProgress,
        );

        // 'unread' is the one retried status
        expect(mockReadDecision).toHaveBeenCalledTimes(1);
        expect(result.decisions![0]).toMatchObject({ ada: "ADA-K", fromKnown: false, readStatus: "no_meeting_date" });
    });

    it("logs the reason of a read that fails on the network, and marks the decision unreadable", async () => {
        const D1 = makeDecision({ ada: "ADA-R", subject: "Έγκριση προϋπολογισμού 2025" });
        mockSearchAll.mockReturnValue(asyncIter([D1]));
        // What fetch throws for a refused connection: the reason is only in the cause.
        mockReadDecision.mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:443") }));
        const consoleLog = vi.spyOn(console, "log").mockImplementation(() => { });

        const result = await pollDecisions(
            makeRequest({ subjects: [{ subjectId: "subA", name: "Κάτι εντελώς διαφορετικό", agendaItemIndex: 1 }] }),
            noopProgress,
        );
        const printed = consoleLog.mock.calls.map(args => format(...args));
        consoleLog.mockRestore();

        expect(printed).toContainEqual(expect.stringContaining("read failed for ADA-R: fetch failed (connect ECONNREFUSED 127.0.0.1:443)"));
        expect(result.decisions![0]).toMatchObject({ ada: "ADA-R", readStatus: "unreadable" });
    });

    it("a known decision declaring this meeting joins the partition as a fact", async () => {
        const D1 = makeDecision({ ada: "ADA-K", subject: "Έγκριση προϋπολογισμού 2025" });
        mockSearchAll.mockReturnValue(asyncIter([D1]));

        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-K", confidence: "high", reasoning: "Title matches" }],
                unmatched: [],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [{ subjectId: "subA", name: "Έγκριση προϋπολογισμού 2025", agendaItemIndex: 1 }],
                knownDecisions: [{ ada: "ADA-K", meetingDate: "2025-01-10", readStatus: "ok" }],
            }),
            noopProgress,
        );

        expect(mockReadDecision).not.toHaveBeenCalled();
        expect(result.matches).toHaveLength(1);
        expect(result.decisions![0].subjectId).toBe("subA");
        expect(result.decisions![0].confidence).toBe(0.9);
    });
});

describe("pollDecisions - candidates of this meeting", () => {
    // Vrilissia ΔΕ jun24_2026: 6Τ75Ω9Ρ-ΥΑΠ declares the session but carries an
    // issue date two days before it, so the window never returns it.
    const own = { ada: "ADA-P", meetingDate: "2025-01-10", readStatus: "ok", own: true };

    it("fetches a candidate of this meeting that the window did not return and lets the resolver match it", async () => {
        mockDecision.mockResolvedValue(makeDecision({ ada: "ADA-P", subject: "Επιστροφή αχρεωστήτως καταβληθέντος ποσού" }));
        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-P", confidence: "high", reasoning: "Title matches" }],
                unmatched: [],
            },
            usage: noUsage,
        });

        const result = await pollDecisions(
            makeRequest({
                subjects: [{ subjectId: "subA", name: "Επιστροφή αχρεωστήτως καταβληθέντος ποσού", agendaItemIndex: 1 }],
                knownDecisions: [own],
            }),
            noopProgress,
        );

        expect(mockDecision).toHaveBeenCalledWith("ADA-P");
        expect(mockReadDecision).not.toHaveBeenCalled();
        expect(result.matches).toMatchObject([{ subjectId: "subA", ada: "ADA-P" }]);
        expect(result.lookups).toBeUndefined();
    });

    it("does not fetch a candidate of this meeting that the window already returned", async () => {
        mockSearchAll.mockReturnValue(asyncIter([makeDecision({ ada: "ADA-P", subject: "In the window" })]));

        const result = await pollDecisions(makeRequest({ knownDecisions: [own] }), noopProgress);

        expect(mockDecision).not.toHaveBeenCalled();
        expect(result.decisions).toHaveLength(1);
    });

    it("does not fetch a known decision of another meeting", async () => {
        await pollDecisions(makeRequest({ knownDecisions: [{ ...own, own: undefined }] }), noopProgress);

        expect(mockDecision).not.toHaveBeenCalled();
    });

    it("skips a candidate of this meeting that is no longer published", async () => {
        mockDecision.mockResolvedValue(makeDecision({ ada: "ADA-P", subject: "Revoked", status: "REVOKED" }));

        const result = await pollDecisions(makeRequest({ knownDecisions: [own] }), noopProgress);

        expect(result.decisions ?? []).toHaveLength(0);
    });

    it("a failed fetch of a candidate of this meeting does not fail the poll", async () => {
        mockDecision.mockRejectedValue(new MockDiavgeiaError(503));

        const result = await pollDecisions(makeRequest({ knownDecisions: [own] }), noopProgress);

        expect(result.decisions ?? []).toHaveLength(0);
    });
});

describe("pollDecisions - extraction gate", () => {
    const matchedRequest = () =>
        makeRequest({
            people: [{ id: "p1", name: "Μαρία Ιωάννου" }],
            subjects: [{ subjectId: "subA", name: "Έγκριση προϋπολογισμού 2025", agendaItemIndex: 1 }],
        });

    function primeOneMatch() {
        mockSearchAll.mockReturnValue(asyncIter([
            makeDecision({ ada: "ADA-D1", subject: "Έγκριση προϋπολογισμού 2025" }),
        ]));
        mockAiChat.mockResolvedValueOnce({
            result: {
                matches: [{ subjectId: "subA", ada: "ADA-D1", confidence: "high", reasoning: "Title matches" }],
                reassignments: [],
                unmatched: [],
            },
            usage: noUsage,
        });
    }

    it("skips extraction and returns null extractions when DECISION_EXTRACTION_ENABLED is not set", async () => {
        vi.stubEnv('DECISION_EXTRACTION_ENABLED', '');
        primeOneMatch();

        const result = await pollDecisions(matchedRequest(), noopProgress);

        expect(result.matches).toHaveLength(1);
        expect(mockExtractDecisions).not.toHaveBeenCalled();
        expect(result.extractions).toBeNull();
    });

    it("runs extraction when DECISION_EXTRACTION_ENABLED=true", async () => {
        primeOneMatch();

        const result = await pollDecisions(matchedRequest(), noopProgress);

        expect(mockExtractDecisions).toHaveBeenCalledTimes(1);
        expect(result.extractions).not.toBeNull();
    });

    it("skips extraction but still links decisions when the request sends extract: false", async () => {
        primeOneMatch();
        const request = matchedRequest();
        request.extract = false;
        request.subjects.push({
            subjectId: "subB",
            name: "Linked earlier",
            agendaItemIndex: 2,
            existingDecision: { ada: "ADA-OLD", decisionTitle: "Old", pdfUrl: "https://diavgeia.gov.gr/doc/ADA-OLD", needsExtraction: true },
        });

        const result = await pollDecisions(request, noopProgress);

        expect(mockExtractDecisions).not.toHaveBeenCalled();
        expect(result.extractions).toBeNull();
        expect(result.matches).toEqual([expect.objectContaining({ subjectId: "subA", ada: "ADA-D1" })]);
        expect(result.decisions).toEqual([expect.objectContaining({ ada: "ADA-D1", subjectId: "subA" })]);
    });

    it("extracts when the request leaves extract out", async () => {
        primeOneMatch();
        const request = matchedRequest();
        expect(request.extract).toBeUndefined();

        const result = await pollDecisions(request, noopProgress);

        expect(mockExtractDecisions).toHaveBeenCalledTimes(1);
        expect(result.extractions).not.toBeNull();
    });

    it("keeps extraction off when the environment is off, even with extract: true", async () => {
        vi.stubEnv('DECISION_EXTRACTION_ENABLED', '');
        primeOneMatch();

        const result = await pollDecisions(makeRequest({ ...matchedRequest(), extract: true }), noopProgress);

        expect(result.matches).toHaveLength(1);
        expect(mockExtractDecisions).not.toHaveBeenCalled();
        expect(result.extractions).toBeNull();
    });
});

describe("pollDecisions - unit and signer scoping", () => {
    it("searches the whole organization when nothing is configured", async () => {
        await pollDecisions(makeRequest(), noopProgress);

        expect(mockSearchAll).toHaveBeenCalledTimes(1);
        expect(mockSearchAll.mock.calls[0][0]).toMatchObject({ org: "6104" });
        expect(mockSearchAll.mock.calls[0][0].unit).toBeUndefined();
        expect(mockSearchAll.mock.calls[0][0].signer).toBeUndefined();
    });

    it("filters by unit alone for a bare entry", async () => {
        await pollDecisions(makeRequest({ diavgeiaUnitIds: ["81689"] }), noopProgress);

        expect(mockSearchAll).toHaveBeenCalledTimes(1);
        expect(mockSearchAll.mock.calls[0][0]).toMatchObject({ unit: "81689" });
        expect(mockSearchAll.mock.calls[0][0].signer).toBeUndefined();
    });

    it("filters by unit and signer for a scoped entry", async () => {
        await pollDecisions(makeRequest({ diavgeiaUnitIds: ["84655:100010590"] }), noopProgress);

        expect(mockSearchAll).toHaveBeenCalledTimes(1);
        expect(mockSearchAll.mock.calls[0][0]).toMatchObject({
            unit: "84655",
            signer: "100010590",
        });
    });

    it("issues one query per entry and mixes bare with scoped", async () => {
        await pollDecisions(
            makeRequest({ diavgeiaUnitIds: ["81689", "84655:100022189"] }),
            noopProgress,
        );

        expect(mockSearchAll).toHaveBeenCalledTimes(2);
        expect(mockSearchAll.mock.calls[0][0]).toMatchObject({ unit: "81689" });
        expect(mockSearchAll.mock.calls[0][0].signer).toBeUndefined();
        expect(mockSearchAll.mock.calls[1][0]).toMatchObject({
            unit: "84655",
            signer: "100022189",
        });
    });

    it("unions two signers on one unit, deduplicating by ADA", async () => {
        // The 2025-09-01 sitting of Athens' 1st Δ.Κ.: the president signed the
        // superseded agenda, the deputy signed the live one. One ADA is
        // returned by both queries and must be counted once.
        const BY_PRESIDENT = makeDecision({ ada: "ADA-P1", subject: "Ημερήσια διάταξη (αναβολή)" });
        const SHARED = makeDecision({ ada: "ADA-SHARED", subject: "Κοινή απόφαση" });
        const BY_DEPUTY = makeDecision({ ada: "ADA-D1", subject: "Ημερήσια διάταξη" });

        mockSearchAll
            .mockReturnValueOnce(asyncIter([BY_PRESIDENT, SHARED]))
            .mockReturnValueOnce(asyncIter([SHARED, BY_DEPUTY]));

        const result = await pollDecisions(
            makeRequest({ diavgeiaUnitIds: ["84655:100022189", "84655:129415"] }),
            noopProgress,
        );

        expect(mockSearchAll).toHaveBeenCalledTimes(2);
        expect(result.metadata?.fetchedCount).toBe(3);
        // The set, not just the count: a dedup that dropped the deputy's
        // decision while double-counting the shared one would also yield 3.
        expect(new Set((result.decisions ?? []).map(d => d.ada)))
            .toEqual(new Set(['ADA-P1', 'ADA-SHARED', 'ADA-D1']));
    });

    it("records the queried scopes in the result metadata", async () => {
        const result = await pollDecisions(
            makeRequest({ diavgeiaUnitIds: ["81689", "84655:129415"] }),
            noopProgress,
        );

        expect(result.metadata?.query).toMatchObject({
            unitIds: ["81689", "84655:129415"],
            scopes: ["81689", "84655:129415"],
        });
    });
});

describe("pollDecisions - ΑΔΑ lookups", () => {
    it("adds a found ΑΔΑ outside the search scope to the documents it reads", async () => {
        const inScope = makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "In scope" });
        const outside = makeDecision({ ada: "9ΩΡΤΩΞ1-0ΥΣ", subject: "Other unit", organizationId: "6104" });
        mockSearchAll.mockReturnValue(asyncIter([inScope]));
        mockDecision.mockResolvedValue(outside);

        const result = await pollDecisions(makeRequest({ lookupAdas: ["9ΩPTΩΞ1-0YΣ"] }), noopProgress);

        expect(mockDecision).toHaveBeenCalledWith("9ΩΡΤΩΞ1-0ΥΣ");
        expect(result.decisions?.map(d => d.ada)).toEqual(["ΑΑΑ1-ΒΒ1", "9ΩΡΤΩΞ1-0ΥΣ"]);
        expect(result.lookups).toEqual([
            { ada: "9ΩΡΤΩΞ1-0ΥΣ", outcome: "found", organizationId: "6104", organizationLabel: null },
        ]);
        expect(mockOrganization).not.toHaveBeenCalled();
    });

    it("does not read a looked-up ΑΔΑ twice when the search already has it", async () => {
        const d = makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "Both" });
        mockSearchAll.mockReturnValue(asyncIter([d]));
        mockDecision.mockResolvedValue(d);

        const result = await pollDecisions(makeRequest({ lookupAdas: ["ΑΑΑ1-ΒΒ1"] }), noopProgress);

        expect(result.decisions).toHaveLength(1);
        expect(result.lookups?.[0].outcome).toBe("found");
    });

    it("names the organization when the document belongs to another one", async () => {
        mockDecision.mockResolvedValue(makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "Elsewhere", organizationId: "9999" }));
        mockOrganization.mockResolvedValue({ uid: "9999", label: "ΔΗΜΟΣ ΑΛΛΟΣ" });

        const result = await pollDecisions(makeRequest({ lookupAdas: ["ΑΑΑ1-ΒΒ1"] }), noopProgress);

        expect(result.lookups).toEqual([
            { ada: "ΑΑΑ1-ΒΒ1", outcome: "found", organizationId: "9999", organizationLabel: "ΔΗΜΟΣ ΑΛΛΟΣ" },
        ]);
        expect(result.decisions?.map(d => d.ada)).toEqual(["ΑΑΑ1-ΒΒ1"]);
    });

    it("reports not_found for a 404 and for a document that is not published", async () => {
        mockDecision
            .mockRejectedValueOnce(new MockDiavgeiaError(404))
            .mockResolvedValueOnce(makeDecision({ ada: "ΓΓΓ1-ΔΔ1", subject: "Revoked", status: "REVOKED" }));

        const result = await pollDecisions(makeRequest({ lookupAdas: ["ΑΑΑ1-ΒΒ1", "ΓΓΓ1-ΔΔ1"] }), noopProgress);

        expect(result.lookups?.map(l => [l.ada, l.outcome])).toEqual([
            ["ΑΑΑ1-ΒΒ1", "not_found"],
            ["ΓΓΓ1-ΔΔ1", "not_found"],
        ]);
        expect(result.decisions).toEqual([]);
    });

    it("reports error for any other failure and still finishes the poll", async () => {
        mockDecision.mockRejectedValue(new MockDiavgeiaError(503));

        const result = await pollDecisions(makeRequest({ lookupAdas: ["ΑΑΑ1-ΒΒ1"] }), noopProgress);

        expect(result.lookups).toEqual([{ ada: "ΑΑΑ1-ΒΒ1", outcome: "error", organizationId: null, organizationLabel: null }]);
    });

    it("reports not_found for a value that is not an ΑΔΑ, without calling Diavgeia", async () => {
        const result = await pollDecisions(makeRequest({ lookupAdas: ["hello"] }), noopProgress);

        expect(mockDecision).not.toHaveBeenCalled();
        expect(result.lookups).toEqual([{ ada: "hello", outcome: "not_found", organizationId: null, organizationLabel: null }]);
    });

    it("returns no lookups field when the request has none", async () => {
        const result = await pollDecisions(makeRequest(), noopProgress);
        expect(result.lookups).toBeUndefined();
    });

    it("falls back to organization id when organization name lookup fails", async () => {
        mockDecision.mockResolvedValue(makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "Elsewhere", organizationId: "9999" }));
        mockOrganization.mockRejectedValue(new Error("down"));

        const result = await pollDecisions(makeRequest({ lookupAdas: ["ΑΑΑ1-ΒΒ1"] }), noopProgress);

        expect(result.lookups).toEqual([
            { ada: "ΑΑΑ1-ΒΒ1", outcome: "found", organizationId: "9999", organizationLabel: "9999" },
        ]);
        expect(result.decisions?.map(d => d.ada)).toEqual(["ΑΑΑ1-ΒΒ1"]);
    });
});

describe("pollDecisions - linked decision without an ΑΔΑ", () => {
    it("sends the PDF to extraction and skips the Diavgeia metadata fetch", async () => {
        const result = await pollDecisions(
            makeRequest({
                people: [{ id: "p1", name: "Person" }],
                subjects: [{
                    subjectId: "s1",
                    name: "Manual subject",
                    agendaItemIndex: 1,
                    existingDecision: {
                        decisionTitle: "",
                        pdfUrl: "https://files.example/decision.pdf",
                        needsExtraction: true,
                    },
                }],
            }),
            noopProgress,
        );

        const [subjects] = mockExtractDecisions.mock.calls[0];
        expect(subjects).toEqual([expect.objectContaining({
            subjectId: "s1",
            decision: { pdfUrl: "https://files.example/decision.pdf", ada: null, protocolNumber: null },
        })]);
        expect(mockDecision).not.toHaveBeenCalled();
        expect(result.extractions).not.toBeNull();
    });

    it("leaves a decision without an ΑΔΑ out of the resolver's linked context", async () => {
        mockSearchAll.mockReturnValue(asyncIter([makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "Some decision" })]));

        await pollDecisions(
            makeRequest({
                subjects: [
                    { subjectId: "s1", name: "Manual", agendaItemIndex: 1, existingDecision: { decisionTitle: "", pdfUrl: "https://files.example/a.pdf" } },
                    { subjectId: "s2", name: "Open", agendaItemIndex: 2 },
                ],
            }),
            noopProgress,
        );

        const prompt = JSON.stringify(mockAiChat.mock.calls[0]);
        expect(prompt).not.toContain("ADA: undefined");
    });
});

describe("pollDecisions - the metadata of linked decisions", () => {
    afterEach(() => {
        configureSinks(null);
        mockDecision.mockReset();
    });
    const linked = (ada?: string) => makeRequest({
        extract: false,
        subjects: [{ subjectId: "s1", name: "One", agendaItemIndex: 1, existingDecision: { ada, decisionTitle: "One", pdfUrl: "https://files.example/a.pdf", needsExtraction: true } }],
    });
    /** Runs a poll whose lookups take 200 ms, and gives the milliseconds of each recorded "Fetch decisions". */
    const fetches = async (request: PollDecisionsRequest) => {
        const took: number[] = [];
        configureSinks([{ name: "test", onPhaseEnd: (_run, p) => { if (p.name === "Fetch decisions") took.push(Date.parse(p.endedAt!) - Date.parse(p.startedAt)); } }]);
        mockDecision.mockImplementation(() => new Promise(resolve => { setTimeout(resolve, 200, makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "One" })); }));
        await runWithTelemetry({ taskType: "pollDecisions", taskVersion: 1, taskId: "t1", env: "development" }, () => pollDecisions(request, noopProgress));
        return took;
    };

    it("records the wait for them in the step that asks Diavgeia", async () => {
        const [search, metadata, ...more] = await fetches(linked("ΑΑΑ1-ΒΒ1"));
        expect(more).toEqual([]);
        expect(search).toBeLessThan(150);
        expect(metadata).toBeGreaterThanOrEqual(150);
    });

    it("records no second fetch when there is nothing to look up", async () => {
        expect(await fetches(linked())).toHaveLength(1);
    });
});

describe("pollDecisions - a cancel", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        for (const mock of [mockDecision, mockOrganization]) mock.mockReset();
    });
    const never = () => new Promise<never>(() => { });
    const decision = makeDecision({ ada: "ΑΑΑ1-ΒΒ1", subject: "One" });

    it.each([
        ["the search", () => { mockSearchAll.mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: vi.fn(never) }) }); return mockSearchAll; }, {}],
        ["the lookup of a typed ΑΔΑ", () => { mockSearchAll.mockReturnValue(asyncIter([])); mockDecision.mockImplementation(never); return mockDecision; }, { lookupAdas: ["9ΩPTΩΞ1-0YΣ"] }],
    ])("ends the wait for %s at once", async (_name, arrange, overrides) => {
        const log = vi.spyOn(console, "log").mockImplementation(() => { });
        const waiting = arrange();
        const calls = waiting.mock.calls.length;
        const task = startTask(pollDecisions, makeRequest(overrides));
        await vi.waitFor(() => expect(waiting.mock.calls.length).toBeGreaterThan(calls));

        expect(await task.cancel()).toMatchObject({ status: "cancelled" });
        expect(log.mock.calls.flat().join("\n")).not.toMatch(/lookup .*:/);
    });

    it("ends as a cancel in the last wait, for the metadata of a linked decision", async () => {
        vi.spyOn(console, "log").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
        mockSearchAll.mockReturnValue(asyncIter([]));
        mockDecision.mockImplementation(never);
        const task = startTask(pollDecisions, makeRequest({
            extract: false,
            subjects: [{ subjectId: "s1", name: "One", agendaItemIndex: 1, existingDecision: { ada: "ΑΑΑ1-ΒΒ1", decisionTitle: "One", pdfUrl: "https://files.example/a.pdf", needsExtraction: true } }],
        }));
        await vi.waitFor(() => expect(mockDecision).toHaveBeenCalled());

        const ended = await task.cancel();
        expect(ended).toMatchObject({ status: "cancelled" });
        expect(ended.result).toBeUndefined();
    });

    it("is not a document that cannot be read", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => { });
        mockSearchAll.mockReturnValue(asyncIter([decision, makeDecision({ ada: "ΑΑΑ2-ΒΒ2", subject: "Two" })]));
        // The read fails in the way that an aborted request fails
        let abort!: (error: Error) => void;
        mockReadDecision.mockReset();
        mockReadDecision.mockImplementation(() => new Promise((_, reject) => { abort = reject; }));
        const task = startTask(pollDecisions, makeRequest());
        await vi.waitFor(() => expect(mockReadDecision).toHaveBeenCalled());

        const ended = task.cancel();
        abort(new DOMException("This operation was aborted", "AbortError") as unknown as Error);

        expect(await ended).toMatchObject({ status: "cancelled" });
        expect(log.mock.calls.flat().join("\n")).not.toMatch(/read failed|PHASE 0/);
    });
});

import { describe, it, expect, vi } from "vitest";

vi.mock("./ai.js", () => ({ aiChat: vi.fn(), addUsage: vi.fn(), NO_USAGE: {}, NO_USAGE_STATS: {} }));

import { getBatchProcessingSystemPrompt, getSpeakerContributionsSystemPrompt, getSubjectDescriptionSystemPrompt } from "../tasks/summarize/prompts.js";
import { getMergeSubjectsSystemPrompt } from "../tasks/summarize/mergeSubjects.js";
import { getSystemPrompt as getAgendaSystemPrompt, getUserPrompt as getAgendaUserPrompt } from "../tasks/processAgenda.js";
import { buildSystemPrompt as buildFixSystemPrompt, buildUserPrompt as buildFixUserPrompt } from "../tasks/fixTranscript.js";
import { meetingsOnlySystemPrompt } from "./agendaMeetingRecord.js";
import { buildSubjectContextPrompts } from "./claudeSearch.js";
import { importanceGuidelines } from "./importanceGuidelines.js";
import { municipalWordsIn } from "./municipalWords.js";
import { gapResolverSystemPrompt, resolverSystemPrompt } from "../tasks/pollDecisions.js";
import { readingSystemPrompt } from "../tasks/utils/readDecisionDocument.js";
import { extractionSystemPrompt, extractionUserPrompt, memberMatchSystemPrompt } from "../tasks/utils/decisionPdfExtraction.js";
import { buildSystemPrompt as buildSpeakerSystemPrompt, buildUserPrompt as buildSpeakerUserPrompt } from "./speakerIdentification.js";
import type { ProcessAgendaRequest, RosterPerson } from "../types.js";

const topicLabels = [{ name: "Περιβάλλον", description: "Πράσινο, απορρίμματα, ανακύκλωση" }];

const agendaRequest: Omit<ProcessAgendaRequest, "callbackUrl"> = {
    agendaUrl: "https://example.org/agenda.pdf",
    people: [{ id: "p1", name: "Μαρία Παππά", role: "Δήμαρχος", party: "Πόλη Μπροστά" }],
    topicLabels,
    cityName: "Χαλάνδρι",
    cityLanguage: "el",
    date: "2026-03-04",
};

const roster: RosterPerson[] = [
    { id: "p1", name: "Μαρία Παππά", role: "Πρόεδρος", party: "Πόλη Μπροστά", partyHead: true, memberOfMeetingBody: true },
    { id: "p2", name: "Νίκος Δήμου", role: "Αντιδήμαρχος Καθαριότητας", party: null, memberOfMeetingBody: false },
];

/**
 * Every prompt that names the kind of the authority, as a municipality gets it.
 * The pipeline words its prompts for a region too (schemalabz/opencouncil-tasks#124),
 * and these snapshots prove that the text for a municipality stays the same,
 * character for character.
 */
describe("the prompts of a municipality", () => {
    it("summarize: batch processing", () => {
        expect(getBatchProcessingSystemPrompt({
            cityName: "Χαλάνδρι",
            cityLanguage: "el",
            date: "2026-03-04",
            topicLabels,
            administrativeBodyName: "Δημοτικό Συμβούλιο",
        })).toMatchSnapshot();
    });

    it("summarize: speaker contributions", () => {
        expect(getSpeakerContributionsSystemPrompt("Δημοτικό Συμβούλιο", "el")).toMatchSnapshot();
    });

    it("summarize: subject merge", () => {
        expect(getMergeSubjectsSystemPrompt()).toMatchSnapshot();
    });

    it("summarize: subject description", () => {
        expect(getSubjectDescriptionSystemPrompt("Δημοτικό Συμβούλιο", "el")).toMatchSnapshot();
        expect(getSubjectDescriptionSystemPrompt()).toMatchSnapshot();
    });

    it("the importance guidelines", () => {
        expect(importanceGuidelines("agenda")).toMatchSnapshot();
        expect(importanceGuidelines("debate")).toMatchSnapshot();
    });

    it("pollDecisions: the resolvers", () => {
        expect(resolverSystemPrompt()).toMatchSnapshot();
        expect(gapResolverSystemPrompt()).toMatchSnapshot();
    });

    it("pollDecisions: the reading of a document", () => {
        expect(readingSystemPrompt()).toMatchSnapshot();
    });

    it("pollDecisions: the extraction of a decision", () => {
        expect(extractionSystemPrompt()).toMatchSnapshot();
        expect(extractionUserPrompt("Μαρία Παππά", "Το σώμα ψηφίζει ονομαστικά.")).toMatchSnapshot();
        expect(extractionUserPrompt(undefined, undefined)).toMatchSnapshot();
    });

    it("pollDecisions: the matching of names", () => {
        expect(memberMatchSystemPrompt()).toMatchSnapshot();
    });

    it("processAgenda: system prompt", () => {
        expect(getAgendaSystemPrompt("el")).toMatchSnapshot();
    });

    it("processAgenda: user prompt", () => {
        expect(getAgendaUserPrompt({ kind: "pdf", base64: "" }, agendaRequest)).toMatchSnapshot();
    });

    it("the meeting record of an invitation", () => {
        expect(meetingsOnlySystemPrompt()).toMatchSnapshot();
    });

    it("fixTranscript", () => {
        expect(buildFixSystemPrompt("el")).toMatchSnapshot();
        expect(buildFixUserPrompt("Χαλάνδρι", [{ name: "Πόλη Μπροστά", people: [{ name: "Μαρία Παππά" }] }], [{ name: "Έγκριση προϋπολογισμού" }], ["πρώτο", "δεύτερο"])).toMatchSnapshot();
    });

    it("speaker identification", () => {
        expect(buildSpeakerSystemPrompt("el")).toMatchSnapshot();
        expect(buildSpeakerUserPrompt({
            cityName: "Χαλάνδρι",
            administrativeBodyName: "Δημοτικό Συμβούλιο",
            meetingDate: "2026-03-04",
            roster,
            knownSpeakers: [],
            chunkIndex: 0,
            chunkCount: 1,
            segments: [{ speakerLabel: "S1", start: 0, end: 4, text: "Καλησπέρα σας." }],
        })).toMatchSnapshot();
    });

    it("subject context search", () => {
        expect(buildSubjectContextPrompts({
            subjectName: "Ανάπλαση πλατείας",
            subjectDescription: "Προς έγκριση η μελέτη ανάπλασης.",
            cityName: "Χαλάνδρι",
            cityLanguage: "el",
            administrativeBodyName: "Δημοτικό Συμβούλιο",
            date: "2026-03-04",
        })).toMatchSnapshot();
    });
});

const regionRoster: RosterPerson[] = [
    { id: "p1", name: "Μαρία Παππά", role: "Πρόεδρος", party: "Θεσσαλία Μπροστά", partyHead: true, memberOfMeetingBody: true },
    { id: "p2", name: "Νίκος Γεωργίου", role: "Αντιπεριφερειάρχης Υποδομών", party: null, memberOfMeetingBody: false },
];

const regionAgendaRequest: Omit<ProcessAgendaRequest, "callbackUrl"> = {
    ...agendaRequest,
    people: [{ id: "p1", name: "Μαρία Παππά", role: "Περιφερειάρχης", party: "Θεσσαλία Μπροστά" }],
    cityName: "Θεσσαλία",
    authorityType: "region",
};

/** The same prompts as a region gets them: no word of a municipality, and the region's own words. */
describe("the prompts of a region", () => {
    const prompts: Record<string, () => string> = {
        "summarize: batch processing": () => getBatchProcessingSystemPrompt({
            cityName: "Θεσσαλία",
            cityLanguage: "el",
            date: "2026-03-04",
            topicLabels,
            administrativeBodyName: "Περιφερειακό Συμβούλιο",
            authorityType: "region",
        }),
        "summarize: speaker contributions": () => getSpeakerContributionsSystemPrompt("Περιφερειακό Συμβούλιο", "el", "region"),
        "summarize: subject description": () => getSubjectDescriptionSystemPrompt("Περιφερειακό Συμβούλιο", "el", "region"),
        "the importance guidelines of an agenda": () => importanceGuidelines("agenda", "region"),
        "the importance guidelines of a debate": () => importanceGuidelines("debate", "region"),
        "pollDecisions: the resolver": () => resolverSystemPrompt("region"),
        "pollDecisions: the gap resolver": () => gapResolverSystemPrompt("region"),
        "pollDecisions: the reading of a document": () => readingSystemPrompt("region"),
        "pollDecisions: the extraction of a decision": () => extractionSystemPrompt("region"),
        "pollDecisions: the user prompt of an extraction": () => extractionUserPrompt("Μαρία Παππά", "Το σώμα ψηφίζει ονομαστικά.", "region"),
        "pollDecisions: the matching of names": () => memberMatchSystemPrompt("region"),
        "summarize: subject merge": () => getMergeSubjectsSystemPrompt("region"),
        "processAgenda: system prompt": () => getAgendaSystemPrompt("el", "region"),
        "processAgenda: user prompt": () => getAgendaUserPrompt({ kind: "pdf", base64: "" }, regionAgendaRequest),
        "the meeting record of an invitation": () => meetingsOnlySystemPrompt("region"),
        "fixTranscript: system prompt": () => buildFixSystemPrompt("el", "region"),
        "fixTranscript: user prompt": () => buildFixUserPrompt("Θεσσαλία", [{ name: "Θεσσαλία Μπροστά", people: [{ name: "Μαρία Παππά" }] }], [{ name: "Έγκριση προϋπολογισμού" }], ["πρώτο"], "region"),
        "speaker identification: system prompt": () => buildSpeakerSystemPrompt("el", "region"),
        "speaker identification: user prompt": () => buildSpeakerUserPrompt({
            cityName: "Θεσσαλία",
            authorityType: "region",
            administrativeBodyName: "Περιφερειακό Συμβούλιο",
            meetingDate: "2026-03-04",
            roster: regionRoster,
            knownSpeakers: [],
            chunkIndex: 0,
            chunkCount: 1,
            segments: [{ speakerLabel: "S1", start: 0, end: 4, text: "Καλησπέρα σας." }],
        }),
        "subject context search: system prompt": () => buildSubjectContextPrompts({
            subjectName: "Συντήρηση επαρχιακού δρόμου",
            subjectDescription: "Προς έγκριση η μελέτη συντήρησης.",
            cityName: "Θεσσαλία",
            cityLanguage: "el",
            administrativeBodyName: "Περιφερειακό Συμβούλιο",
            date: "2026-03-04",
            authorityType: "region",
        }).systemPrompt,
        "subject context search: user prompt": () => buildSubjectContextPrompts({
            subjectName: "Συντήρηση επαρχιακού δρόμου",
            subjectDescription: "Προς έγκριση η μελέτη συντήρησης.",
            cityName: "Θεσσαλία",
            cityLanguage: "el",
            administrativeBodyName: "Περιφερειακό Συμβούλιο",
            date: "2026-03-04",
            authorityType: "region",
        }).userPrompt,
    };

    it.each(Object.keys(prompts))("%s has no word of a municipality", name => {
        expect(municipalWordsIn(prompts[name]())).toEqual([]);
    });

    it("finds the words of a municipality in the prompts of a municipality", () => {
        expect(municipalWordsIn(getAgendaSystemPrompt("el"))).not.toEqual([]);
        expect(municipalWordsIn(buildSpeakerSystemPrompt("el"))).not.toEqual([]);
        expect(municipalWordsIn("Η ΔΗΜΟΣΙΕΥΣΗ έγινε σε δημόσιο χώρο, unlistedCapacity")).toEqual([]);
        expect(municipalWordsIn("προς τους δημότες")).toHaveLength(1);
        expect(municipalWordsIn("στην 286 ΑΚΣ, στις 31 – 40 ΑΔΣ, Α.Δ.Σ. 12")).toHaveLength(3);
        expect(municipalWordsIn("ΑΔΣΑ ΚΑΚΣ")).toEqual([]);
    });

    it("names the region and its officers", () => {
        expect(prompts["summarize: batch processing"]()).toContain("Περιφέρεια: Θεσσαλία");
        expect(prompts["processAgenda: user prompt"]()).toContain("της περιφέρειας Θεσσαλία");
        expect(prompts["processAgenda: user prompt"]()).toContain('"ΕΙΣΗΓΗΤΗΣ: ΠΕΡΙΦΕΡΕΙΑΡΧΗΣ"');
        expect(prompts["fixTranscript: user prompt"]()).toContain("Region: Θεσσαλία");
        expect(prompts["speaker identification: user prompt"]()).toContain("Region: Θεσσαλία");
    });

    it("asks for the town of a place, which a municipality must not write", () => {
        expect(prompts["summarize: batch processing"]()).toContain("«Οδός Κύπρου 12, Λάρισα»");
        expect(prompts["processAgenda: system prompt"]()).toContain("«Οδός Κύπρου 12, Λάρισα»");
        expect(getAgendaSystemPrompt("el")).toContain("ΜΗΝ προσθέτεις πόλη, περιοχή ή χώρα");
    });

    it("judges the importance of a subject with the rules of a region", () => {
        for (const when of ["agenda", "debate"] as const) {
            const region = importanceGuidelines(when, "region");
            expect(region).not.toEqual(importanceGuidelines(when));
            expect(region).toContain('το "doNotNotify" είναι η συνηθισμένη τιμή');
            expect(region).toContain("περιφερειακή ενότητα");
            expect(importanceGuidelines(when)).not.toContain("περιφερειακή ενότητα");
        }
        expect(importanceGuidelines("debate", "region")).toContain("Υπήρξε πραγματική διαφωνία");
        expect(importanceGuidelines("agenda", "region")).not.toContain("Υπήρξε πραγματική διαφωνία");
        expect(prompts["summarize: subject description"]()).toContain("προς τους πολίτες της περιφέρειας");
        expect(prompts["processAgenda: system prompt"]()).toContain("περιφερειακή ενότητα");
    });

    it("tells a region what the notification's radius is and what has no point", () => {
        for (const when of ["agenda", "debate"] as const) {
            const region = importanceGuidelines(when, "region");
            expect(region).toContain('περίπου 400 μέτρα ("near") ή 1,5 χιλιόμετρο ("wide") από ΕΝΑ σημείο');
            expect(region).toContain("✓ Ολόκληρη πόλη ή περιφερειακή ενότητα, δίκτυο δρόμων, κόλπος, λίμνη");
            expect(region).not.toContain('"wide" - Η ευρύτερη περιοχή');
            expect(region).toContain('(όχι οι αναμορφώσεις και οι τροποποιήσεις τους, που είναι "doNotNotify")');
            expect(region).toContain("Μελέτη Περιβαλλοντικών Επιπτώσεων, ΜΠΕ");
            expect(importanceGuidelines(when)).not.toContain("400 μέτρα");
        }
    });

    it("reads the decisions of a region as a regional council's", () => {
        expect(prompts["pollDecisions: the resolver"]()).toContain("Greek regional council agenda subjects");
        expect(prompts["pollDecisions: the reading of a document"]()).toContain("ΑΠΟΦΑΣΗ ΠΕΡΙΦΕΡΕΙΑΡΧΗ");
        expect(prompts["pollDecisions: the reading of a document"]()).toContain('"ΠΕΡΙΦΕΡΕΙΑΚΟ ΣΥΜΒΟΥΛΙΟ"');
        const extraction = prompts["pollDecisions: the extraction of a decision"]();
        expect(extraction).toContain("ΣΥΝΘΕΣΗ ΠΕΡΙΦΕΡΕΙΑΚΟΥ ΣΥΜΒΟΥΛΙΟΥ");
        expect(extraction).toContain("**mayorPresent**: Whether the regional governor (Περιφερειάρχης/Περιφερειάρχη) was present");
        expect(extraction).toContain("«προεδρεύοντος του Αντιπεριφερειάρχη κ. Χ»");
        expect(extraction).toContain("prints the governor as the first line of the list of those present");
        expect(extraction).toContain("never copy that line into presentMembers or compositionMembers");
        expect(extraction).toContain("records a split vote by group (παράταξη)");
        expect(extraction).toContain('"Ο κ. Χ απεχώρησε στην 286η απόφαση"');
        expect(extractionSystemPrompt()).toContain('"Ο κ. Χ απεχώρησε στην 286 ΑΚΣ"');
        expect(extractionSystemPrompt()).toContain('"Ο/Η Δήμαρχος ... προσκλήθηκε νομίμως και παρέστη"');
        expect(extractionSystemPrompt()).not.toContain("παράταξη");
        expect(prompts["pollDecisions: the user prompt of an extraction"]()).toContain("The regional governor (Περιφερειάρχης) is: Μαρία Παππά");
        expect(extractionSystemPrompt()).toContain("**mayorPresent**: Whether the city mayor (Δήμαρχος/Δήμαρχο) was present");
    });

    it("gives the kinds of a region meeting with no article of the municipal Code", () => {
        const rules = meetingsOnlySystemPrompt("region");
        expect(rules).not.toMatch(/\(άρθρ/);
        expect(rules).toContain("Λογοδοσίας της περιφερειακής αρχής");
        expect(meetingsOnlySystemPrompt()).toContain("(άρθρο 150)");
    });
});

import { describe, it, expect } from "vitest";
import { buildMinutesStream, buildStream, matchMinutes, passesGate, type TimedUtterance, type TurnMatch } from "./matching.js";
import type { Turn } from "./turns.js";

const turn = (index: number, label: string, text: string): Turn => ({ index, label, key: label.toLowerCase(), page: 3, offset: index * 1000, text, stageDirections: 0 });
const utterance = (i: number, text: string): TimedUtterance => ({ utteranceId: `u${i}`, text, start: i * 10, end: i * 10 + 9, speakerTagId: "tag-1", speakerId: null });
const filler = (n: number, seed: number) => Array.from({ length: n }, (_, i) => `λέξη${(i * 31 + seed * 17) % 997}`).join(" ");

describe("matchMinutes", () => {
    it("counts an utterance split across two turns in both, each for its words", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(30, 1)} ${filler(5, 2)}`), turn(1, "ΔΗΜΑΡΧΟΣ", filler(15, 3))];
        const m = matchMinutes(turns, [utterance(0, filler(30, 1)), utterance(1, `${filler(5, 2)} ${filler(15, 3)}`)]);
        expect([...m.utterances[1].byTurn]).toEqual([[0, 5], [1, 15]]);
        expect(m.utterances[1]).toMatchObject({ tokens: 20, matched: 20 });
        expect(m.turns.map(t => t.matchRate)).toEqual([1, 1]);
    });

    it("gives an empty turn a match rate of 0, and it never passes the gate", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", filler(20, 1)), turn(1, "ΔΗΜΑΡΧΟΣ", ""), turn(2, "ΠΡΟΕΔΡΟΣ", filler(20, 2))];
        const m = matchMinutes(turns, [utterance(0, `${filler(20, 1)} ${filler(20, 2)}`)]);
        expect(m.turns[1]).toEqual({ tokens: 0, matched: 0, matchRate: 0 });
        expect(passesGate(m.turns[1])).toBe(false);
    });
});

describe("buildMinutesStream", () => {
    const words = (printed: string, spoken: string) => buildMinutesStream([{ text: printed }], buildStream([{ text: spoken }])).map(t => t.text);

    it("joins the pieces of a word that we wrote or that the minutes print in another place", () => {
        expect(words("ού τε των άρ θρων, για παράδει γμα.", "ούτε των άρθρων για παράδειγμα")).toEqual(["ούτε", "των", "άρθρων,", "για", "παράδειγμα."]);
        expect(words("μ πορούμε τ ης Κυρί α Ιγγλέση", "μπορούμε της κυρία Εκλέση")).toEqual(["μπορούμε", "της", "Κυρία", "Ιγγλέση"]);
        // «σ ε» is one word, so «ε αυτό» does not become «εαυτό».
        expect(words("αντίρρηση σ ε αυτό, ν α πω", "αντίρρηση σε αυτό να πω τον εαυτό")).toEqual(["αντίρρηση", "σε", "αυτό,", "να", "πω"]);
        expect(words("η αναγκαιότητα, η αναγκα ιότητα που", "εδώ που")).toEqual(["η", "αναγκαιότητα,", "η", "αναγκαιότητα", "που"]);
    });

    it("gives the joined word its comparison form, so it aligns with our word", () => {
        const stream = buildMinutesStream([{ text: "ο κ ύριος είν αι" }], buildStream([{ text: "ο κύριος είναι" }]));
        expect(stream.map(t => t.norm)).toEqual(["ο", "κ", "ειναι"]);
    });

    it("leaves two words in a row that we wrote, a word that nobody wrote, and words with punctuation between them", () => {
        // «παρά» and «δείγμα» are both our words; «Τέντηδεν» is no word; «κατ'» ends in an apostrophe and «Α.» in a dot.
        expect(words("παρά δείγμα", "παρά το δείγμα ένα παράδειγμα")).toEqual(["παρά", "δείγμα"]);
        expect(words("ο Τέντη δεν", "ο Στέδης δεν")).toEqual(["ο", "Τέντη", "δεν"]);
        expect(words("κατ' αρχάς ο Α. νθρωπος, ο – τι", "καταρχάς άνθρωπος ότι")).toEqual(["κατ'", "αρχάς", "ο", "Α.", "νθρωπος,", "ο", "τι"]);
    });

    it("leaves two words that cannot be the halves of one printed word, even when their letters give a word of ours", () => {
        // Each line: the minutes, our text. Our text holds the joined word and not the second piece.
        expect(words("το ν. 4555", "με τον νόμο 4555")).toEqual(["το", "ν.", "4555"]);
        expect(words("ορίων που ν’ ανταποκρίνεται", "ορίων θα πουν να ανταποκρίνεται")).toEqual(["ορίων", "που", "ν’", "ανταποκρίνεται"]);
        expect(words("από τη Λ. Κηφισίας", "το τηλ της λεωφόρου")).toEqual(["από", "τη", "Λ.", "Κηφισίας"]);
        expect(words("ανά χείρας, περί ορισμού", "αναχείρας ανά περιορισμού περί")).toEqual(["ανά", "χείρας,", "περί", "ορισμού"]);
        expect(words("στο open mall", "στοopen στο μολ")).toEqual(["στο", "open", "mall"]);
        expect(words("ΧΩΡΟ Υ/Σ", "οι χώρους του χώρο")).toEqual(["ΧΩΡΟ", "Υ/Σ"]);
        expect(words("Α Π Ο Φ Α Σ Η", "από την α")).toEqual(["Α", "Π", "Ο", "Φ", "Α", "Σ", "Η"]);
    });

    it("leaves the pieces apart across two turns", () => {
        expect(buildMinutesStream([{ text: "ού" }, { text: "τε" }], buildStream([{ text: "ούτε" }])).map(t => t.text)).toEqual(["ού", "τε"]);
    });

    it("writes a look-alike letter of a Greek word as its Greek letter", () => {
        expect(words("ΒIΠΑ, Поλεοδομικών", "")).toEqual(["ΒΙΠΑ,", "Πολεοδομικών"]);
    });
});

describe("passesGate", () => {
    it("passes a turn exactly at the gate and fails one word under", () => {
        const at: TurnMatch = { tokens: 10, matched: 6, matchRate: 0.6 };
        expect(passesGate(at)).toBe(true);
        expect(passesGate({ ...at, matched: 5, matchRate: 0.5 })).toBe(false);
    });
});

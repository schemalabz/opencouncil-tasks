import { describe, it, expect } from "vitest";
import { core, correctFromTurns, countWords, isAbbreviation, isArtefact, isFigure, isInitialsOf, isShortFor, isTypo, keepsOurs, printedAsName, rewriteUtterance, sameSoundInflection, sameSoundSpelling, sameStem, sameWord, type Change } from "./corrections.js";
import { buildStream, matchMinutes, type TimedUtterance } from "./matching.js";
import { normalizeToken } from "./text.js";
import type { Turn } from "./turns.js";

const turn = (index: number, label: string, text: string): Turn => ({ index, label, key: label.toLowerCase(), page: 3, offset: index * 1000, text, stageDirections: 0 });
const utterance = (i: number, text: string, tag = "tag-1"): TimedUtterance => ({ utteranceId: `u${i}`, text, start: i * 10, end: i * 10 + 9, speakerTagId: tag, speakerId: null });
const filler = (n: number, seed: number) => Array.from({ length: n }, (_, i) => `λέξη${(i * 31 + seed * 17) % 997}`).join(" ");
const run = (turns: Turn[], utterances: TimedUtterance[]) => correctFromTurns(turns, utterances, matchMinutes(turns, utterances));
/** One turn that prints `printed`, one utterance that says `spoken`, both between the same filler. */
const none = { utterancesChanged: 0, substitutions: 0, insertions: 0, deletions: 0, insertionsSkipped: 0, deletionsSkipped: 0 };
/** One of our words, by its position in the utterance, replaced by one word of the minutes. */
const replace = (index: number, word: string, name = true): Change => ({ from: index, to: index + 1, words: [word], name });
/** The words of a text as stream tokens, as the minutes or the transcript hold them. */
const tokens = (text: string) => buildStream([{ text }]);
const single = (spoken: string, printed: string) => run([turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} ${printed} ${filler(20, 2)}`)], [utterance(0, `${filler(20, 1)} ${spoken} ${filler(20, 2)}`)]);

describe("rewriteUtterance and core", () => {
    it("replaces the words one by one and keeps our punctuation around and between them", () => {
        expect(rewriteUtterance("Ο κύριος Ρημάκης, παρακαλώ.", [replace(2, "Δημάκης")])).toBe("Ο κύριος Δημάκης, παρακαλώ.");
        expect(rewriteUtterance("«Έξυπνες διαβάσεις» λοιπόν.", [replace(0, "Έξυπνοι"), replace(1, "δρόμοι»")])).toBe("«Έξυπνοι δρόμοι» λοιπόν.");
        expect(rewriteUtterance("στη Θουκιδίδου, – Μεσόγειον και", [replace(1, "Θουκυδίδου"), replace(3, "Μεσογείων")])).toBe("στη Θουκυδίδου, – Μεσογείων και");
    });

    it("keeps the dot of an abbreviation and drops a sentence-final dot, so our dot is never doubled", () => {
        expect(core("Δ.Σ.,")).toBe("Δ.Σ.");
        expect(core("κ.")).toBe("κ.");
        expect(core("Μεσογείων.")).toBe("Μεσογείων");
        expect(core("της.")).toBe("της");
        expect(rewriteUtterance("τη γνώμη τους.", [replace(2, "της.")])).toBe("τη γνώμη της.");
    });

    it("keeps an elision apostrophe as part of the word", () => {
        expect(core("απ'")).toBe("απ'");
        expect(rewriteUtterance("Άρα γι' αυτό", [replace(1, "γι'")])).toBe("Άρα γι' αυτό");
    });

    it("replaces a span by another number of words, with our punctuation before the first and after the last", () => {
        expect(rewriteUtterance("να δούμε «το θέμα», παρακαλώ", [{ from: 2, to: 4, words: ["τα", "δύο", "θέματα"] }])).toBe("να δούμε «τα δύο θέματα», παρακαλώ");
        expect(rewriteUtterance("και το πρώτο – δεύτερο θέμα.", [{ from: 2, to: 5, words: ["επόμενο"] }])).toBe("και το επόμενο θέμα.");
    });

    it("removes words, and gives the closing mark to the word before when that word has none", () => {
        expect(rewriteUtterance("το είπαμε ήδη εμείς. Πάμε", [{ from: 2, to: 4, words: [] }])).toBe("το είπαμε. Πάμε");
        expect(rewriteUtterance("το είπαμε, ήδη. Πάμε", [{ from: 2, to: 3, words: [] }])).toBe("το είπαμε, Πάμε");
        expect(rewriteUtterance("λέει «όχι τώρα» αυτός", [{ from: 1, to: 2, words: [] }])).toBe("λέει «τώρα» αυτός");
    });

    it("adds words after the word before them, and moves our mark to their end when the minutes print no mark before them", () => {
        expect(rewriteUtterance("να πούμε ότι", [{ from: 2, to: 2, words: ["κύριε", "Πρόεδρε,"], name: false }])).toBe("να πούμε κύριε Πρόεδρε, ότι");
        expect(rewriteUtterance("να πούμε. Ότι", [{ from: 2, to: 2, words: ["ξανά"] }])).toBe("να πούμε ξανά. Ότι");
        expect(rewriteUtterance("στον κ. που", [{ from: 2, to: 2, words: ["Δήμαρχο"], name: true }])).toBe("στον κ. Δήμαρχο που");
    });

    it("writes the minutes' marks around added words, and the capitals that follow them", () => {
        expect(rewriteUtterance("να πούμε. Ότι", [{ from: 2, to: 2, words: ["Ξανά"], markBefore: "." }])).toBe("να πούμε. Ξανά Ότι");
        expect(rewriteUtterance("να πούμε. Ότι", [{ from: 2, to: 2, words: ["Ξανά", "και", "ξανά."], markBefore: "." }])).toBe("να πούμε. Ξανά και ξανά. Ότι");
        expect(rewriteUtterance("τα αντικείμενα. Πάμε", [{ from: 2, to: 2, words: ["τα", "οποία", "θεωρώ"], markBefore: "," }])).toBe("τα αντικείμενα, τα οποία θεωρώ. Πάμε");
        expect(rewriteUtterance("να πούμε ότι", [{ from: 2, to: 2, words: ["εμείς,"], markBefore: "," }])).toBe("να πούμε, εμείς, ότι");
        expect(rewriteUtterance("να πούμε ότι", [{ from: 2, to: 2, words: ["Ναι.", "Εμείς"], markBefore: "." }])).toBe("να πούμε. Ναι. Εμείς ότι");
        expect(rewriteUtterance("Δυστυχώς, λυπάμαι.", [{ from: 0, to: 0, words: ["Ναι,", "δυστυχώς."], markBefore: "." }])).toBe("Ναι, δυστυχώς. Δυστυχώς, λυπάμαι.");
        expect(rewriteUtterance("Το πιάνουμε από εκεί", [{ from: 0, to: 0, words: ["Λοιπόν,", "να"], markBefore: ".", lowerAfter: true }])).toBe("Λοιπόν, να το πιάνουμε από εκεί");
        expect(rewriteUtterance("πιάνουμε από εκεί", [{ from: 0, to: 0, words: ["Λοιπόν."], markBefore: "." }])).toBe("Λοιπόν. Πιάνουμε από εκεί");
        expect(rewriteUtterance("Να πούμε", [{ from: 0, to: 0, words: ["και"], lowerAfter: false }])).toBe("και Να πούμε");
    });

    it("writes the minutes' marks between the words that take the place of ours", () => {
        expect(rewriteUtterance("Στη δεύτερη δεν μπορώ.", [{ from: 0, to: 1, words: ["Έτσι.", "Τη"] }])).toBe("Έτσι. Τη δεύτερη δεν μπορώ.");
        expect(rewriteUtterance("είναι αντισυνταγματικό.", [{ from: 1, to: 2, words: ["αντισταθμιστικό,", "πώς", "το", "λένε,"] }])).toBe("είναι αντισταθμιστικό, πώς το λένε.");
    });

    it("keeps the capital of our sentence and drops the capital of the minutes' sentence", () => {
        expect(rewriteUtterance("Ωραία, πάμε. Εμείς λέμε", [{ from: 2, to: 3, words: ["εσείς"] }])).toBe("Ωραία, πάμε. Εσείς λέμε");
        expect(rewriteUtterance("και ωραία πάμε", [{ from: 1, to: 2, words: ["Λοιπόν"] }])).toBe("και λοιπόν πάμε");
        expect(rewriteUtterance("Και εμείς λέμε", [{ from: 0, to: 1, words: [] }])).toBe("Εμείς λέμε");
        // A name and an acronym keep their capitals; a capital of ours inside a sentence stays.
        expect(rewriteUtterance("και ο ρημάκης είπε", [replace(2, "Δημάκης")])).toBe("και ο Δημάκης είπε");
        expect(rewriteUtterance("και το κηφι είπε", [{ from: 2, to: 3, words: ["ΚΗΦΗ"] }])).toBe("και το ΚΗΦΗ είπε");
        expect(rewriteUtterance("και ο Ρημάκης είπε", [{ from: 2, to: 3, words: ["Δημάκης"] }])).toBe("και ο Δημάκης είπε");
    });

    it("applies several changes of one utterance, each at its own place", () => {
        expect(rewriteUtterance("εμείς ε λέμε ότι το θέμα", [{ from: 1, to: 2, words: [] }, { from: 3, to: 3, words: ["εδώ"] }, replace(5, "ζήτημα", false)])).toBe("εμείς λέμε εδώ ότι το ζήτημα");
    });
});

describe("isFigure, isAbbreviation and isArtefact", () => {
    it.each([
        ["3.200.000", true], ["91,69%", true], ["1ο", true], ["δεκαπέντε", true], ["ευρώ", true], ["Ευρώ.", true],
        ["ένα", false], ["μια", false], ["θέμα", false],
    ])("figure: %s → %s", (word, figure) => {
        expect(isFigure(tokens(word)[0])).toBe(figure);
    });

    it.each([
        // A number word with a feminine, a masculine or a genitive ending, which the comparison form keeps as letters.
        ["τριακόσιες", true], ["διακόσιοι", true], ["τριακοσίων", true], ["χιλιάδες", true], ["χιλιάδων", true], ["εκατομμύρια", true],
        ["δεκατέσσερις", true], ["Χίλιες,", true], ["τριών", true], ["τεσσάρων", true], ["εκατόν", true], ["δισεκατομμυρίων", true],
        // The masculine accusative of the hundreds and of «χίλιοι», and every case of «χιλιάδα», «εκατοντάδα» and «δεκάδα».
        ["διακόσιους", true], ["χίλιους", true], ["πεντακόσιους", true], ["χιλιάδας", true],
        ["εκατοντάδα", true], ["εκατοντάδας", true], ["εκατοντάδες", true], ["εκατοντάδων", true],
        ["δεκάδα", true], ["δεκάδας", true], ["δεκάδες", true], ["δεκάδων", true],
        // The forms of «ένας» are the article far more often than the number.
        ["ένα", false], ["μια", false], ["μία", false], ["έναν", false], ["ενός", false], ["μιας", false], ["ένας", false],
        // A word that only starts with the letters of a number word.
        ["χιλιόμετρα", false], ["εξής", false], ["τριακοσιοστός", false], ["εκατοστά", false], ["δεκαδικά", false], ["εκατονταετία", false],
    ])("figure by its inflection: %s → %s", (word, figure) => {
        expect(isFigure(tokens(word)[0])).toBe(figure);
    });

    it("leaves the comparison form of an inflected number word as letters", () => {
        expect(normalizeToken("τριακόσιες")).toBe("τριακοσιεσ");
        expect(normalizeToken("χιλιάδων")).toBe("χιλιαδων");
    });

    it.each([
        ["τ.μ.", true], ["κ.λπ.", true], ["Δ.Σ.,", true], ["(Ν.Π.Δ.Δ.)", true], ["Α.", true], ["παρ.", true], ["αρ.", true], ["κλπ", true], ["χλμ", true],
        // A short word that ends a sentence is not an abbreviation.
        ["της.", false], ["ναι.", false], ["θέμα.", false], ["παρά", false],
    ])("abbreviation: %s → %s", (word, abbreviation) => {
        expect(isAbbreviation(tokens(word)[0])).toBe(abbreviation);
    });

    it.each([
        ["Αλκιβιάδη", "Αλ.", true], ["Ευθυμίας,", "Ευθ.,", true], ["Συνεδρίου.", "Συν.", true], ["υποπαράγραφος", "(υποπαρ.)", true], ["αριθμό", "αρ ιθ.", true],
        // The full stop is printed apart from its word.
        ["Σταματίας", "Στ .", true], ["Σεραφείμ,", "Σερ .,", true],
        // No full stop, the whole word, another word, or a word that ends a sentence.
        ["Αλκιβιάδη", "Αλ", false], ["παρ", "παρ.", false], ["Αλκιβιάδη", "Αρ.", false], ["θέματα", "θέμα.", false], ["δημοτικού", "δημοτικό.", false],
    ])("short form: %s ← %s → %s", (ours, theirs, short) => {
        const printed = tokens(`${theirs} και`);
        expect(isShortFor(printed.slice(0, -1), tokens(ours), printed[printed.length - 1])).toBe(short);
    });

    it.each([
        ["τέλος ακίνητης περιουσίας", "ΤΑΠ", true], ["οικοδομικό τετράγωνο", "ΟΤ", true], ["Οργανισμό Εσωτερικής Υπηρεσίας,", "ΟΕΥ,", true],
        // Other first letters, small letters, or one word of ours.
        ["τέλος ακίνητης περιουσίας", "ΦΗΧ", false], ["όλα τα", "οτ", false], ["Τάσος", "Τ", false], ["τέλος", "ΤΑΠ", false],
    ])("initials: %s ← %s → %s", (ours, theirs, initials) => {
        expect(isInitialsOf(tokens(theirs), tokens(ours))).toBe(initials);
    });

    it.each([
        ["μ", true], ["τ", true], ["ΘΕΜΑ", true], ["Η.Δ.", true], ["ΑΡΙΘΜΟΣ", true],
        ["η", false], ["Ο", false], ["θέμα", false], ["Θέμα", false],
    ])("artefact: %s → %s", (word, artefact) => {
        expect(isArtefact(tokens(word)[0])).toBe(artefact);
    });
});

describe("keepsOurs", () => {
    const reason = (ours: string, theirs: string) => keepsOurs(tokens(ours), tokens(`και ${theirs}`).slice(1), tokens(`και ${theirs}`)[0]);

    it.each([
        // The minutes are right.
        ["εξήγηση", "εισήγηση", null],
        ["ωραία", "λοιπόν", null],
        ["πλειοψηφίας", "μειοψηφίας", null],
        ["το θέμα", "τα δύο θέματα", "figure"],
        ["το θέμα", "τα πολλά θέματα", null],
        ["", "κύριε Πρόεδρε", null],
        ["ήδη εμείς", "", null],
        ["ΚΑΠ", "ΚΔΑΠ", null],
        ["", "πέρα", null],
        ["θέλει", "πρέπει", null],
        ["Σουράνης", "Σουράνη", null],
        // Our text stays.
        ["3.200.000", "3.200", "figure"],
        ["δεκαπέντε", "δεκαέξι", "figure"],
        ["τριακόσιες", "πεντακόσιες", "figure"],
        ["χιλιάδων", "εκατοντάδων", "figure"],
        ["τριακόσιους", "πεντακόσιους", "figure"],
        ["εκατοντάδες", "δεκάδες", "figure"],
        ["ευρώ", "", "figure"],
        ["πρώτο", "1ο", "figure"],
        ["τετραγωνικά", "τ.μ.", "notation"],
        ["παράγραφος", "παρ.", "notation"],
        ["email", "ημέιλ", "notation"],
        ["Αλκιβιάδη", "Αλ.", "notation"],
        ["αριθμό", "αρ ιθ.", "notation"],
        ["τέλος ακίνητης περιουσίας", "ΤΑΠ", "notation"],
        ["μπορούμε να", "μ πορούμε και", "artefact"],
        ["", "ΘΕΜΑ δέκατο", "artefact"],
        ["", "λοιπόν", "discourse"],
        ["ε ναι", "", "discourse"],
        ["θα", "να", "short word"],
        ["το", "του", "short word"],
        ["πόσοι", "πώς", "short word"],
        ["", "θα", "short word"],
        ["δεν", "", "short word"],
        ["ότι", "", "short word"],
        ["μπορούν", "μπορεί", "ending"],
        ["μοντέλο", "μοντέλου", "ending"],
        ["γειτονικές", "γειτονιές", "ending"],
        ["α β γ δ ε ζ η θ ι", "κάτι", "length"],
    ])("%s → %s: %s", (ours, theirs, expected) => {
        expect(reason(ours, theirs)).toBe(expected);
    });
});

describe("sameWord", () => {
    it.each([
        ["δεχτώ", "δεχθώ", true],
        ["δεσμεύτηκε", "δεσμεύθηκε", true],
        ["προστατευτούν", "προστατευθούν", true],
        ["φτηνότερα", "φθηνότερα", true],
        ["ανοικτή", "ανοιχτή", true],
        ["πληρώνουνε", "πληρώνουν", true],
        ["αποφάσισαν", "αποφασίσανε", true],
        ["πέρυσι", "πέρσι", true],
        ["αν", "εάν", true],
        ["μόνο", "μόνον", true],
        ["ακόμα", "ακόμη", true],
        ["μέρες", "ημέρες", true],
        ["για", "γι'", true],
        ["ποιον", "ποιο", true],
        ["έδωσαν", "δώσανε", true],
        ["κάνανε", "έκαναν", true],
        ["υψηλές", "ψηλές", true],
        // A mishearing, a homophone with another grammar, and another person of the verb are not forms of one word.
        ["Ρημάκης", "Δημάκης", false],
        ["γράφεται", "γράφετε", false],
        ["γνωρίζαμε", "γνωρίζανε", false],
        ["είχα", "είχαν", false],
        ["έδωσα", "δώσανε", false],
        ["βρώμα", "βρόμα", false],
    ])("%s vs %s → %s", (ours, theirs, same) => {
        expect(sameWord(normalizeToken(ours), normalizeToken(theirs))).toBe(same);
    });
});

describe("sameSoundInflection", () => {
    it.each([
        ["συνεχίζεται", "συνεχίζετε", true],
        ["αναφέρετε", "αναφέρεται", true],
        ["συγχωρείται", "συγχωρείτε", true],
        ["άδικοι", "άδικη", true],
        ["υγειονομική", "υγειονομικοί", true],
        ["μνημειώδεις", "μνημειώδης", true],
        // A spelling of the stem, an ending where one form is not a word, and a mishearing are not two inflections.
        ["διευκρίνηση", "διευκρίνιση", false],
        ["βρώμα", "βρόμα", false],
        ["Μεσόγειον", "Μεσογείων", false],
        ["ομηρεία", "ομηρία", false],
        ["απευκτέου", "απευκταίου", false],
        ["Ρημάκης", "Δημάκης", false],
        ["γειτονικές", "γειτονιές", false],
        ["βρίσκονται", "βρίσκεται", false],
    ])("%s vs %s → %s", (ours, theirs, same) => {
        expect(sameSoundInflection(normalizeToken(ours), normalizeToken(theirs))).toBe(same);
    });
});

describe("sameSoundSpelling", () => {
    it.each([
        ["περαιτέρω", "περεταίρω", true],
        ["ελλείμματος", "ελλείματος", true],
        ["απορρίματα", "απορρίμματα", true],
        ["παραληφθεί", "παραλειφθεί", true],
        ["Κουτουβήνη", "Κουτουβίνη", true],
        ["ΚΗΦΙ", "ΚΗΦΗ", true],
        // Another sound is a mishearing, and a word of three sounds or fewer stays under its own rule.
        ["Μπαμπάζογλου", "Παπάζογλου", false],
        ["ΚΑΠ", "ΚΔΑΠ", false],
        ["διαπερής", "διαμπερής", false],
        ["η", "οι", false],
        ["της", "τις", false],
    ])("%s vs %s → %s", (ours, theirs, same) => {
        expect(sameSoundSpelling(normalizeToken(ours), normalizeToken(theirs))).toBe(same);
    });
});

describe("sameStem", () => {
    it.each([
        ["υπάρχουν", "υπάρχει", true],
        ["εξοπλισμού", "εξοπλισμό", true],
        ["θέλουν", "θέλουμε", true],
        ["ασφαλή", "ασφαλής", true],
        ["αυτή", "αυτό", true],
        // Another stem, or an ending of more than three letters.
        ["εξήγηση", "εισήγηση", false],
        ["στάθμιση", "στάθμευση", false],
        ["θέλω", "θέλουμε", false],
        ["το", "τα", false],
    ])("%s vs %s → %s", (ours, theirs, same) => {
        expect(sameStem(normalizeToken(ours), normalizeToken(theirs))).toBe(same);
    });
});

describe("isTypo", () => {
    const inOurs = countWords(tokens("πόσοι ωφελούνται από την πλειοψηφίας"));
    const inMinutes = countWords(tokens("πόσοι ωελούνται και όσοι ωφελούνται από την μειοψηφίας της πλειοψηφίας και της μειοψηφίας"));
    const typo = (ours: string, theirs: string) => isTypo(normalizeToken(ours), normalizeToken(theirs), inOurs, inMinutes);

    it("takes a word that the minutes print one time, one letter from a word that they print in another place", () => {
        expect(typo("ωφελούνται", "ωελούνται")).toBe(true);
    });

    it("does not take a word that the minutes print two times, a word that we wrote, or a word two letters away", () => {
        expect(typo("πλειοψηφίας", "μειοψηφίας")).toBe(false);
        expect(typo("ωελούνται", "ωφελούνται")).toBe(false);
        expect(isTypo("πλειοψηφιασ", "μειοψηφιασ", inOurs, countWords(tokens("της μειοψηφίας και της πλειοψηφίας")))).toBe(false);
    });

    it("does not take a word when the minutes never print ours", () => {
        expect(isTypo("διαπερησ", "διαμπερησ", countWords(tokens("διαπερής διαπερής")), countWords(tokens("διαμπερής")))).toBe(false);
    });
});

describe("printedAsName", () => {
    /** The last word of each text, with the word before it, as the minutes print them. */
    const last = (...texts: string[]) => {
        const stream = buildStream(texts.map(text => ({ text })));
        return printedAsName(stream[stream.length - 1], stream[stream.length - 2]);
    };

    it("takes a word in capitals as an acronym, wherever it stands", () => {
        expect(last("και το ΚΗΦΗ")).toBe(true);
        expect(last("ΚΗΦΗ")).toBe(true);
        expect(last("Τέλος. Ο.Π.Π.Α.Π.")).toBe(true);
    });

    it("takes a capitalised word inside a sentence as a name", () => {
        expect(last("στον κύριο Κουτουβίνη,")).toBe(true);
        expect(last("στην οδό Θουκυδίδου")).toBe(true);
    });

    it("takes a capitalised word after an abbreviation or an honorific as a name", () => {
        expect(last("ο κ. Κουτουβίνη")).toBe(true);
        expect(last("η κα. Κολυβά")).toBe(true);
        expect(last("του Α. Παπάζογλου")).toBe(true);
    });

    it("does not take the first word of a sentence or of a turn as a name", () => {
        expect(last("Ψηφίζουμε. Διευκρινίσεις")).toBe(false);
        expect(last("Τι είπατε; Απορρίμματα")).toBe(false);
        expect(last("Απορρίμματα")).toBe(false);
        expect(last("το έχουμε πει", "Διευκρινίσεις")).toBe(false);
    });

    it("reads a sentence end that the document prints apart from its word", () => {
        expect(last("ψηφίζουμε . Διευκρινίσεις")).toBe(false);
        expect(last("Τι είπατε ; Απορρίμματα")).toBe(false);
        expect(last("ψηφίζουμε » . Διευκρινίσεις")).toBe(false);
        expect(last("στον κύριο – Κουτουβίνη")).toBe(true);
        expect(last("ο κ . Κουτουβίνη")).toBe(true);
    });

    it("does not take a word in small letters as a name", () => {
        expect(last("και για διευκρινίσεις")).toBe(false);
        expect(last("ο κ. πρόεδρος")).toBe(false);
    });
});

describe("correctFromTurns", () => {
    it("never writes another spelling of the same sound, and counts nothing for it", () => {
        for (const [spoken, printed] of [["περαιτέρω", "περεταίρω"], ["απορρίματα", "απορρίμματα"], ["παραληφθεί", "παραλειφθεί"], ["κοινωφελή", "κοινοφελή"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts, spoken).toEqual(none);
        }
    });

    it("writes another spelling of the same sound when the minutes print a name or an acronym", () => {
        expect(single("τον κύριο Κουτουβήνη τον", "τον κ. Κουτουβίνη τον").corrections[0]?.text).toContain("τον κύριο Κουτουβίνη τον");
        expect(single("για το ΚΗΦΙ ήταν", "για το ΚΗΦΗ ήταν").corrections[0]?.text).toContain("για το ΚΗΦΗ ήταν");
        expect(single("στη λεωφόρο Μεσόγειον", "στη λεωφόρο Μεσογείων").corrections[0]?.text).toContain("στη λεωφόρο Μεσογείων");
    });

    it("does not write another spelling of the same sound for a word that only starts a sentence in the minutes", () => {
        expect(single("ψηφίζουμε, διευκρινήσεις θα", "ψηφίζουμε. Διευκρινίσεις θα").corrections).toEqual([]);
    });

    it("corrects the misheard word of a region and leaves the other spelling of its neighbour as we wrote it", () => {
        const { corrections, counts } = single("περαιτέρω Ρημάκης", "περεταίρω Δημάκης");
        expect(corrections[0]?.text).toContain("περαιτέρω Δημάκης");
        expect(counts.substitutions).toBe(1);
    });

    it("never writes the other inflection that sounds the same, and counts nothing for it", () => {
        for (const [spoken, printed] of [["συνεχίζεται", "συνεχίζετε"], ["αναφέρετε", "αναφέρεται"], ["άδικοι", "άδικη"], ["μνημειώδεις", "μνημειώδης"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts, spoken).toEqual(none);
        }
    });

    it("corrects the misheard word of a region and leaves the other inflection of its neighbour as we wrote it", () => {
        const { corrections, counts } = single("συνεχίζεται Ρημάκης", "συνεχίζετε Δημάκης");
        expect(corrections[0]?.text).toContain("συνεχίζεται Δημάκης");
        expect(counts.substitutions).toBe(1);
    });

    it("never writes the other written form of the same word, and counts nothing for it", () => {
        for (const [spoken, printed] of [["δεχτώ", "δεχθώ"], ["πέρυσι", "πέρσι"], ["αγόρασαν", "αγοράσανε"], ["ανοικτή φτηνότερα", "ανοιχτή φθηνότερα"], ["αν", "εάν"], ["έδωσαν", "δώσανε"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts, spoken).toEqual(none);
        }
    });

    it("corrects the misheard word of a region and leaves the other form of its neighbour as we wrote it", () => {
        const { corrections, counts } = single("δεχτώ Ρημάκης", "δεχθώ Δημάκης");
        expect(corrections[0]?.text).toContain("δεχτώ Δημάκης");
        expect(counts.substitutions).toBe(1);
    });

    it("writes a bounded substitution inside a verbatim turn, into the utterance that holds the word", () => {
        const spoken = `${filler(20, 1)} ο κύριος Ρημάκης έχει τον λόγο ${filler(20, 2)}`;
        const printed = `${filler(20, 1)} ο κ. Δημάκης έχει το λόγο ${filler(20, 2)}`;
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", printed)];
        // The misheard name opens the second utterance; the equal word before it is in the first.
        const utterances = [utterance(0, spoken.split(" ").slice(0, 21).join(" ")), utterance(1, spoken.split(" ").slice(21).join(" "))];
        const { corrections, counts } = run(turns, utterances);
        expect(corrections).toHaveLength(1);
        expect(corrections[0]).toMatchObject({ utteranceId: "u1", markUncertain: false, source: { page: 3, label: "ΠΡΟΕΔΡΟΣ", turnIndex: 0 } });
        expect(corrections[0].text).toContain("κύριος Δημάκης έχει τον λόγο");
        expect(counts).toEqual({ ...none, utterancesChanged: 1, substitutions: 1 });
    });

    it("leaves a number word with a gendered or a genitive ending as we wrote it", () => {
        const { corrections, counts } = single("εγκρίναμε τριακόσιες θέσεις εργασίας", "εγκρίναμε πεντακόσιες θέσεις εργασίας");
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
    });

    it("leaves a number word in the masculine accusative as we wrote it", () => {
        const { corrections, counts } = single("προσλάβαμε τριακόσιους υπαλλήλους φέτος", "προσλάβαμε πεντακόσιους υπαλλήλους φέτος");
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
    });

    it("leaves «εκατοντάδες» against «δεκάδες» as we wrote it", () => {
        const { corrections, counts } = single("ήρθαν εκατοντάδες πολίτες στην πλατεία", "ήρθαν δεκάδες πολίτες στην πλατεία");
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
    });

    it("leaves a discourse word that only one side has, and counts it", () => {
        const spoken = `${filler(20, 1)} ε να πούμε ότι ${filler(20, 2)}`;
        const printed = `${filler(20, 1)} να πούμε λοιπόν ότι ${filler(20, 2)}`;
        const { corrections, counts } = run([turn(0, "ΠΡΟΕΔΡΟΣ", printed)], [utterance(0, spoken)]);
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
    });

    it("adds the words that only the minutes have and removes the words that only we have", () => {
        const spoken = `${filler(20, 1)} να πούμε ότι ${filler(20, 2)} το θέμα αυτό εδώ πέρα είναι ${filler(20, 3)}`;
        const printed = `${filler(20, 1)} να πούμε, κύριε Πρόεδρε, ότι ${filler(20, 2)} το θέμα αυτό είναι ${filler(20, 3)}`;
        const { corrections, counts } = run([turn(0, "ΠΡΟΕΔΡΟΣ", printed)], [utterance(0, spoken)]);
        expect(corrections).toHaveLength(1);
        expect(corrections[0].text).toContain("να πούμε, κύριε Πρόεδρε, ότι");
        expect(corrections[0].text).toContain("το θέμα αυτό είναι");
        expect(counts).toEqual({ ...none, utterancesChanged: 1, insertions: 2, deletions: 2 });
    });

    it("writes the marks that the document prints apart from its words", () => {
        // Between the added words, and after the last of them.
        expect(single("να πούμε ότι", "να πούμε κύριοι . Πάμε λοιπόν , ότι").corrections[0]?.text).toContain("να πούμε κύριοι. Πάμε λοιπόν, ότι");
        // Between the words that replace ours. The mark after the last of them stays ours.
        expect(single("την εξήγηση του θέματος,", "την εισήγηση . Επί του θέματος .").corrections[0]?.text).toContain("την εισήγηση. Επί του θέματος,");
        // A run of dots is a gap in the record, not the mark of a word.
        expect(single("να πούμε ότι", "να πούμε κύριοι ……… πάμε λοιπόν ...........: ότι").corrections[0]?.text).toContain("να πούμε κύριοι πάμε λοιπόν ότι");
        // A word with a mark of its own takes no second mark.
        expect(single("να πούμε ότι", "να πούμε κύριοι, . πάμε λοιπόν ότι").corrections[0]?.text).toContain("να πούμε κύριοι, πάμε λοιπόν ότι");
    });

    it("replaces our words by another number of words", () => {
        const { corrections, counts } = single("την εξήγηση του θέματος", "την εισήγηση επί του θέματος");
        expect(corrections[0]?.text).toContain("την εισήγηση επί του θέματος");
        expect(counts).toEqual({ ...none, utterancesChanged: 1, substitutions: 1 });
        expect(single("της υπεραντικοδόμησης που", "της υπέρ ανοικοδόμησης που").corrections[0]?.text).toContain("της υπέρ ανοικοδόμησης που");
    });

    it("puts added words at the end of an utterance or at the start of the next one, by the turn they belong to", () => {
        const utterances = [utterance(0, `${filler(20, 1)} τελείωσα.`), utterance(1, filler(20, 2), "tag-2")];
        const atTheEnd = run([turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} τελείωσα κύριοι συνάδελφοι`), turn(1, "ΔΗΜΑΡΧΟΣ", filler(20, 2))], utterances);
        expect(atTheEnd.corrections).toEqual([expect.objectContaining({ utteranceId: "u0", text: `${filler(20, 1)} τελείωσα κύριοι συνάδελφοι.`, source: expect.objectContaining({ turnIndex: 0 }) })]);
        expect(atTheEnd.counts).toEqual({ ...none, utterancesChanged: 1, insertions: 2 });
        const atTheStart = run([turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} τελείωσα`), turn(1, "ΔΗΜΑΡΧΟΣ", `Αγαπητοί φίλοι ${filler(20, 2)}`)], utterances);
        expect(atTheStart.corrections).toEqual([expect.objectContaining({ utteranceId: "u1", text: `Αγαπητοί φίλοι ${filler(20, 2)}`, source: expect.objectContaining({ turnIndex: 1 }) })]);
        expect(atTheStart.counts).toEqual({ ...none, utterancesChanged: 1, insertions: 2 });
    });

    it("leaves added words that fall in two turns alone", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} τελείωσα κύριοι συνάδελφοι`), turn(1, "ΔΗΜΑΡΧΟΣ", `Αγαπητοί φίλοι ${filler(20, 2)}`)];
        expect(run(turns, [utterance(0, `${filler(20, 1)} τελείωσα.`), utterance(1, filler(20, 2), "tag-2")]).corrections).toEqual([]);
    });

    it("never removes every word of an utterance", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} ${filler(20, 2)}`)];
        const { corrections, counts } = run(turns, [utterance(0, filler(20, 1)), utterance(1, "Ακούγομαι τώρα;"), utterance(2, filler(20, 2))]);
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, deletionsSkipped: 2 });
    });

    it("corrects nothing from a turn under the verbatim gate", () => {
        const spoken = `${filler(30, 1)} ο κύριος Ρημάκης είπε ${filler(30, 2)}`;
        const printed = `${filler(30, 1)} ο κύριος Δημάκης είπε ${filler(30, 3)} ${filler(40, 4)}`;
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", printed)];
        const utterances = [utterance(0, spoken)];
        const matching = matchMinutes(turns, utterances);
        expect(matching.turns[0].matchRate).toBeLessThan(0.6);
        expect(correctFromTurns(turns, utterances, matching).corrections).toEqual([]);
    });

    it("writes a rewording next to a split word, and leaves the split word and a spacing-only difference alone", () => {
        const spoken = `${filler(20, 1)} είναι σωστό ${filler(20, 2)} ωραία ${filler(20, 3)} εν τάξει ${filler(20, 4)} μπορούμε ${filler(20, 5)}`;
        // pdf.js split «είναι» and «μπορούμε» in a justified line; «λάθος» and «λοιπόν» are the secretary's words.
        const printed = `${filler(20, 1)} είνα ι λάθος ${filler(20, 2)} λοιπόν ${filler(20, 3)} εντάξει ${filler(20, 4)} μ πορούμε ${filler(20, 5)}`;
        const { corrections, counts } = run([turn(0, "ΠΡΟΕΔΡΟΣ", printed)], [utterance(0, spoken)]);
        expect(corrections).toEqual([expect.objectContaining({ text: spoken.replace("σωστό", "λάθος").replace("ωραία", "λοιπόν") })]);
        expect(counts).toEqual({ ...none, utterancesChanged: 1, substitutions: 2 });
    });

    it("writes a split word of the minutes as one word, and a look-alike letter as its Greek letter", () => {
        // «ού τε» and «άρ θρων» are pieces; the «I» of «ΒIΟΠΑ» is Latin and the «П» of «Поλεοδομικών» is Cyrillic.
        const { corrections } = single("ούτε κολλήσερ εγώ στα ΒΟΠΑ των μονοδομικών άρθρων", "ού τε κωλυσιεργώ στα ΒIΟΠΑ των Поλεοδομικών άρ θρων");
        expect(corrections[0].text).toContain(" ούτε κωλυσιεργώ στα ΒΙΟΠΑ των Πολεοδομικών άρθρων ");
    });

    it("keeps our word where the minutes print its first letters and a full stop", () => {
        const { corrections, counts } = single("του Αλκιβιάδη και της Ευθυμίας, Σταυριανής Αρβανίτη, του Ελεγκτικού Συνεδρίου", "του Αλ. και της Ευθ., Στ. Αρ., του Ελ. Συν.");
        expect(corrections).toEqual([]);
        expect(counts).toEqual(none);
        // A pair of the same region that is another word is still written.
        expect(single("του Αλκιβιάδη Παπαδουράκη και", "του Αλ. Βαβουράκη και").corrections[0].text).toContain(" του Αλκιβιάδη Βαβουράκη και ");
        // The minutes print the full stop apart from the short form.
        expect(single("από τους Σεραφείμ, Σταματίνα, Δέσποινα και", "από τους Σερ ., Στ., Δέσ. και").corrections).toEqual([]);
        expect(single("και της Ευθυμίας. Αποτελείται από", "και της Ευθ . Αποτελείται από").corrections).toEqual([]);
    });

    it("leaves a region of more than eight words alone", () => {
        const nine = "ένα θέμα που δεν είχαμε δει ποτέ ως τώρα";
        const { corrections, counts } = single("και", `και ${nine}`);
        expect(corrections).toEqual([]);
        expect(counts).toEqual({ ...none, insertionsSkipped: 9 });
        expect(single("και", "και ένα θέμα που δεν είχαμε δει ποτέ").corrections).toHaveLength(1);
    });

    it("writes every pair of a region, keeping our punctuation between the words", () => {
        expect(single("Θουκιδίδου Μεσόγειον διαπερής Ρημάκης Μεσόγειον", "Θουκυδίδου Μεσογείων διαμπερής Δημάκης Μεσογείων").corrections[0]?.text).toContain("Θουκυδίδου Μεσογείων διαμπερής Δημάκης Μεσογείων");
        expect(single("Θουκιδίδου, – Μεσόγειον", "Θουκυδίδου Μεσογείων").corrections[0]?.text).toContain("Θουκυδίδου, – Μεσογείων");
        expect(single("Θουκιδίδου Μεσόγειον ωραία Ρημάκης", "Θουκυδίδου Μεσογείων λοιπόν Δημάκης").corrections[0]?.text).toContain("Θουκυδίδου Μεσογείων λοιπόν Δημάκης");
    });

    it("leaves one short word against another alone, and writes it when the minutes print an acronym", () => {
        for (const [spoken, printed] of [["θα", "να"], ["το", "του"], ["πόσοι", "πώς"], ["εμάς", "μας"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts, spoken).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
        }
        expect(single("το ΚΑΠ είναι", "το ΚΔΑΠ είναι").corrections[0]?.text).toContain("το ΚΔΑΠ είναι");
        // Two short words in one region are a rewording, and the words agree with each other.
        expect(single("το θέμα", "τα θέματα").corrections[0]?.text).toContain("τα θέματα");
    });

    it("leaves one short word that only one side has alone", () => {
        for (const [spoken, printed] of [["Όχι, δεν θέλω να πω", "Όχι, θέλω να πω"], ["άμα ψάξουμε", "άμα θα ψάξουμε"], ["ενημέρωσε ότι λείπει", "ενημέρωσε λείπει"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts.insertionsSkipped + counts.deletionsSkipped, spoken).toBe(1);
        }
        expect(single("το θέμα είναι", "το θέμα αυτό είναι").corrections[0]?.text).toContain("το θέμα αυτό είναι");
    });

    it("leaves one word against the same stem with another ending alone, and writes it for a name", () => {
        for (const [spoken, printed] of [["που μπορούν να", "που μπορεί να"], ["νικητήριο μοντέλο είναι", "νικητήριο μοντέλου είναι"]]) {
            const { corrections, counts } = single(spoken, printed);
            expect(corrections, spoken).toEqual([]);
            expect(counts, spoken).toEqual({ ...none, insertionsSkipped: 1, deletionsSkipped: 1 });
        }
        expect(single("της κυρίας Σουράνης και", "της κυρίας Σουράνη και").corrections[0]?.text).toContain("κυρίας Σουράνη και");
    });

    it("leaves a typing error of the minutes alone", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} πόσοι ωελούνται τελικά ${filler(20, 2)} όσοι ωφελούνται είναι ${filler(20, 3)}`)];
        const { corrections } = run(turns, [utterance(0, `${filler(20, 1)} πόσοι ωφελούνται τελικά ${filler(20, 2)} όσοι ωφελούνται είναι ${filler(20, 3)}`)]);
        expect(corrections).toEqual([]);
    });

    it("leaves the first word of the transcript alone, with no equal word before it", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `Δημάκης έχει το λόγο ${filler(30, 1)}`)];
        const { corrections, counts } = run(turns, [utterance(0, `Ρημάκης έχει τον λόγο ${filler(30, 1)}`)]);
        expect(corrections).toEqual([]);
        expect(counts).toMatchObject({ substitutions: 0, insertionsSkipped: 1, deletionsSkipped: 1 });
    });

    it("leaves a region that spans two utterances alone", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} Μεσογείων Δημάκης ${filler(20, 2)}`)];
        expect(run(turns, [utterance(0, `${filler(20, 1)} Μεσόγειον`), utterance(1, `Ρημάκης ${filler(20, 2)}`)]).corrections).toEqual([]);
    });

    it("leaves a region whose minutes words fall in two turns alone", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} Δημάκης`), turn(1, "ΔΗΜΑΡΧΟΣ", `Μεσογείων ${filler(20, 2)}`)];
        expect(run(turns, [utterance(0, `${filler(20, 1)} Ρημάκης Μεσόγειον ${filler(20, 2)}`)]).corrections).toEqual([]);
    });

    it("writes the minutes' word when it does not sound like ours, and when the minutes print our word elsewhere", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} η μειοψηφίας ${filler(20, 2)} της πλειοψηφίας ${filler(20, 3)} την εισήγηση ${filler(20, 4)}`)];
        const { corrections } = run(turns, [utterance(0, `${filler(20, 1)} η πλειοψηφίας ${filler(20, 2)} της πλειοψηφίας ${filler(20, 3)} την εξήγηση ${filler(20, 4)}`)]);
        expect(corrections).toEqual([expect.objectContaining({ text: `${filler(20, 1)} η μειοψηφίας ${filler(20, 2)} της πλειοψηφίας ${filler(20, 3)} την εισήγηση ${filler(20, 4)}` })]);
    });

    it("leaves figures, abbreviations, another script and headings alone", () => {
        const pairs = [["3.200.000 ευρώ", "3.200 ευρώ"], ["δεκαπέντε μέρες", "δεκαέξι μέρες"], ["χίλια ευρώ το", "χίλια το"], ["το πρώτο θέμα", "το 1ο θέμα"],
            ["εκατό τετραγωνικά μέτρα", "εκατό τ.μ."], ["στην παράγραφο αυτή", "στην παρ. αυτή"], ["το email μας", "το ημέιλ μας"], ["ψηφίζουμε εμείς", "ψηφίζουμε ΘΕΜΑ δέκατο εμείς"]];
        for (const [spoken, printed] of pairs) expect(single(spoken, printed).corrections, spoken).toEqual([]);
    });

    it("corrects a one-word utterance whose neighbours align", () => {
        const turns = [turn(0, "ΠΡΟΕΔΡΟΣ", `${filler(20, 1)} Μεσογείων ${filler(20, 2)}`)];
        const { corrections } = run(turns, [utterance(0, filler(20, 1)), utterance(1, "Μεσόγειον."), utterance(2, filler(20, 2))]);
        expect(corrections).toEqual([expect.objectContaining({ utteranceId: "u1", text: "Μεσογείων." })]);
    });
});

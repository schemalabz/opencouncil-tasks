import type { Edit } from "./align.js";
import { passesGate, type Matching, type StreamToken, type TimedUtterance } from "./matching.js";
import { foldText, levenshtein, phoneticKey } from "./text.js";
import type { Turn } from "./turns.js";
import type { FixFromMinutesReport, FixFromMinutesResult } from "../../types.js";

/**
 * The text corrections: inside a turn that passes the verbatim gate, the words
 * of an utterance that differ from the minutes are replaced by the words the
 * minutes print in their place. The minutes can print more words than we
 * wrote, or fewer: the task adds and removes words too. No model decides a
 * correction.
 *
 * The rule is: the minutes are right, unless we are sure that our text is
 * right or that the difference is not speech. An error of the minutes is
 * accepted. The exceptions below are the cases where our text stays:
 *
 * - Figures. A number, an amount or «ευρώ» on either side, also a cardinal
 *   number word in any gender or case except the forms of «ένας»
 *   («τριακόσιες», «διακόσιους»), and «χιλιάδα», «εκατοντάδα», «δεκάδα» and
 *   «εκατομμύριο» in any case. «3.200.000» and «3.200» are different
 *   amounts, and the secretary writes «€», «1ο» and «26» where the speaker
 *   said the words (see isFigure).
 * - Abbreviations and another script. «τετραγωνικά» against «τ.μ.»,
 *   «παράγραφος» against «παρ.», «email» against «ημέιλ»: the secretary's
 *   notation, not other words (see isAbbreviation and isLatin). The same holds
 *   for the first letters of our word with a full stop: «Αλκιβιάδη» against
 *   «Αλ.», «Συνεδρίου» against «Συν.» (see isShortFor), and for the first
 *   letter of each of our words in capital letters: «τέλος ακίνητης
 *   περιουσίας» against «ΤΑΠ» (see isInitialsOf).
 * - Two written forms of one word. «δεχτώ» and «δεχθώ», «αν» and «εάν»,
 *   «έδωσαν» and «δώσανε» are the same word in two registers (see sameWord).
 * - Two inflections that sound the same. «συνεχίζεται» and «συνεχίζετε» are
 *   both words, and only the sentence says which one the speaker said (see
 *   sameSoundInflection).
 * - Two spellings of one sound, unless the minutes print a name or an
 *   acronym. The recogniser heard the word right (see sameSoundSpelling and
 *   printedAsName).
 * - One word against the same stem with another ending, unless the minutes
 *   print a name or an acronym. «μπορούν» and «μπορεί», «μοντέλο» and
 *   «μοντέλου»: the secretary changes the person, the number or the case, and
 *   often gets it wrong (see sameStem).
 * - A typing error of the minutes, unless the minutes print a name or an
 *   acronym. «ωφελούνται» against «ωελούνται»: the minutes print their word
 *   one time only, and they print our word in another place (see isTypo).
 * - One short word against another. «θα» and «να», «το» and «του», «η» and
 *   «οι»: the secretary's grammar (see MIN_PHONETIC_KEY_LENGTH).
 * - One short word that only one side has. «δεν», «ότι», «θα», «η»: the
 *   minutes add and drop them, and «δεν» turns the sentence into its opposite
 *   (see keepsOurs).
 * - Discourse words that only one side has. The minutes add «λοιπόν» and
 *   «έτσι» and drop «ε» and «ναι» (see DISCOURSE_WORDS).
 * - Artefacts of the document. A letter that pdf.js split from its word in a
 *   justified line and that buildMinutesStream did not join («τ ης»), an
 *   agenda heading inside a turn («ΘΕΜΑ 10ο Η.Δ.»), and a region longer than
 *   MAX_REGION_TOKENS.
 *
 * The utterance count and the timestamps never change, and no utterance is
 * left without a word.
 */

/**
 * A difference region holds at most this many words on each side. A longer
 * region is text that one side does not have (a decision that the secretary
 * pasted, a passage that the recording missed), not a correction. A starting
 * value: on the two Παπάγου meetings that we read before their review, 15 of
 * the 1,934 regions are longer, and none moved an utterance closer to its
 * reviewed text.
 */
export const MAX_REGION_TOKENS = 8;
/**
 * A word whose phonetic key is shorter than this is a short word. One short
 * word against another word is never a correction: «η» and «οι», «να» and
 * «θα», «το» and «του» share a key or differ by one sound, and the secretary
 * chose the word. The same holds when only one of the two words is short:
 * «πόσοι» and «πώς» are two words. On the two meetings that we read before
 * their review, 241 regions were such a pair that the minutes do not print as
 * a name, and 2% of them moved an utterance closer to its reviewed text. The
 * 33 pairs that the minutes print as a name or an acronym («ΣΒΕ» → «ΣΜΠΕ»,
 * «ΚΑΠ» → «ΚΑΠΕ») are written: 73% of them did.
 */
export const MIN_PHONETIC_KEY_LENGTH = 4;

/**
 * The differences between two written forms of one word, each replaced by one
 * form: the learned and the common consonant cluster («δεχθώ» / «δεχτώ»,
 * «φθηνότερα» / «φτηνότερα», «δεσμευθεί» / «δεσμευτεί», «ανοικτή» / «ανοιχτή»),
 * the movable final ε of a verb («πληρώνουν» / «πληρώνουνε», «αποφάσισαν» /
 * «αποφασίσανε»), «πέρυσι» / «πέρσι» and «υψηλές» / «ψηλές». On the two Παπάγου
 * meetings that we read before their review, 240 regions held only pairs of
 * this kind, of the kinds of REGISTER_FORMS, or of the two kinds below, and
 * one of them moved an utterance closer to its reviewed text.
 */
const WORD_FORMS: [RegExp, string][] = [
    [/χθ/g, "χτ"], [/φθ/g, "φτ"], [/σθ/g, "στ"], [/κτ/g, "χτ"], [/([αε])υθ/g, "$1υτ"], [/νε$/, "ν"], [/^περυσι/, "περσι"], [/^υψηλ/, "ψηλ"],
];
/**
 * Pairs of whole words that are one word in two registers, each replaced by
 * one form: the learned and the common form («εάν» / «αν», «ακόμη» / «ακόμα»,
 * «ημέρα» / «μέρα», «διότι» / «γιατί»), the movable final ν of a pronoun
 * («ποιον» / «ποιο») and the elided forms that the aligner does not already
 * pair («γι'» / «για»). On the two Παπάγου meetings that we read before
 * their review the minutes print «εάν» for our «αν» 36 times and «μόνον» for
 * our «μόνο» 19 times, and the reviewer kept our form every time.
 */
const REGISTER_FORMS: Record<string, string> = {
    εαν: "αν", μονον: "μονο", ακομη: "ακομα", ημερα: "μερα", ημερεσ: "μερεσ", ωσ: "εωσ", τιποτε: "τιποτα", υποψιν: "υποψη",
    γι: "για", ν: "να", διοτι: "γιατι", κανα: "κανενα", δικια: "δικη", μεσ: "μεσα", εβδομαδα: "βδομαδα", εβδομαδεσ: "βδομαδεσ",
    καινουριο: "καινουργιο", χαριν: "χαρη", ποιον: "ποιο", αυτον: "αυτο", τετοιον: "τετοιο",
};
const wordForm = (norm: string) => {
    const form = WORD_FORMS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), norm);
    return REGISTER_FORMS[form] ?? form;
};
/** The past tense with its augment and the common form without it: «έδωσαν» / «δώσανε», «έκαναν» / «κάνανε». Both arguments are word forms. */
const differInAugment = (a: string, b: string) => a.startsWith("ε") && a.slice(1) === b && b.endsWith("αν");

/** Whether two comparison forms (see normalizeToken) are two written forms of one word. Such a pair is never a correction. */
export function sameWord(ours: string, theirs: string): boolean {
    const a = wordForm(ours);
    const b = wordForm(theirs);
    return a === b || differInAugment(a, b) || differInAugment(b, a);
}

/**
 * The endings of two inflections of one word that sound the same, in the
 * comparison form: the passive third person and the active second person
 * plural of a verb («συνεχίζεται» / «συνεχίζετε»), the masculine plural and
 * the feminine singular of an adjective («άδικοι» / «άδικη»), and the plural
 * and the singular in «-είς» / «-ής» («μνημειώδεις» / «μνημειώδης»).
 *
 * Both forms are words, so the sound does not say which one the speaker said
 * and the "minutes never print our word" rule does not either: the sentence
 * does, and no rule here reads the sentence. On the seven reviewed Παπάγου
 * meetings 26 of the 243 changed words were of this kind. On the two meetings
 * that we read before their review 15 of 114 were, in 14 utterances, and none
 * of them moved an utterance closer to its reviewed text: the reviewer kept
 * our form every time.
 *
 * Other endings that sound the same are not in the list, because there one
 * form is a spelling error or a form the recogniser made up: «Μεσόγειον» /
 * «Μεσογείων», «ομηρεία» / «ομηρία», «απευκτέου» / «απευκταίου». The rule on
 * the two spellings of one sound decides those (see sameSoundSpelling). This
 * list holds for a name too.
 */
const SAME_SOUND_ENDINGS: [string, string][] = [["ται", "τε"], ["οι", "η"], ["εισ", "ησ"]];
const differInEnding = (a: string, b: string, endA: string, endB: string) =>
    a.endsWith(endA) && b.endsWith(endB) && a.slice(0, -endA.length) === b.slice(0, -endB.length);

/** Whether two comparison forms are two inflections of one word that sound the same. Such a pair is never a correction. */
export function sameSoundInflection(ours: string, theirs: string): boolean {
    return SAME_SOUND_ENDINGS.some(([a, b]) => differInEnding(ours, theirs, a, b) || differInEnding(ours, theirs, b, a));
}

/**
 * Whether two comparison forms are two spellings of one sound, in a word long
 * enough to be misheard. A shorter pair («η» and «οι») stays under the rule
 * of MIN_PHONETIC_KEY_LENGTH: it is the secretary's choice of word.
 *
 * The recogniser heard such a word right, so the pair is a question of
 * spelling, and the secretary's spelling is not more correct than ours. In
 * the minutes of Πέραμα, Ίλιον and Κατερίνη 46 of the 199 changed words were
 * of this kind. By a reading of the 36 that are not a name or an acronym, 17
 * were errors of the minutes («περαιτέρω» → «περεταίρω», «ελλείμματος» →
 * «ελλείματος», «παραληφθεί» → «παραλειφθεί»), 17 were pairs where both
 * spellings are in use («ταμειακό» / «ταμιακό») and 2 were corrections
 * («αύλιου» → «αύλειου»). The minutes of Παπάγου-Χολαργός have more
 * spellings right than wrong («απορρίματα» → «απορρίμματα»), and those
 * corrections are lost: a rule that does not read the word cannot tell the
 * two municipalities apart.
 */
export function sameSoundSpelling(ours: string, theirs: string): boolean {
    const key = phoneticKey(ours);
    return key.length >= MIN_PHONETIC_KEY_LENGTH && key === phoneticKey(theirs);
}

/**
 * A stem has at least this many letters, and an ending at most
 * MAX_ENDING_LENGTH. Starting values: on the two Παπάγου meetings that we
 * read before their review, a stem of three letters with an ending of three
 * gave the most pairs for the fewest corrections lost.
 */
export const MIN_STEM_LENGTH = 3;
export const MAX_ENDING_LENGTH = 3;

/**
 * Whether two comparison forms are one stem with two endings: the same first
 * letters, and at most MAX_ENDING_LENGTH other letters at the end of each.
 *
 * Both forms are words. The secretary changes the person, the number, the
 * case or the tense of the word that the speaker said («Υπάρχουν πλήρεις
 * απαλλαγές» → «Υπάρχει πλήρεις απαλλαγή», «Το νικητήριο μοντέλο» →
 * «μοντέλου», «Δεν θέλουν» → «Δεν θέλουμε»), and the recogniser hears an
 * ending well. On the two meetings above, about 70 regions were one such
 * pair that the minutes do not print as a name, and 5 of them moved an
 * utterance closer to its reviewed text («διακόπτω» → «διακόπτει»). A name is
 * written all the same («Σουράνης» → «Σουράνη»): the secretary knows its
 * form.
 *
 * The rule holds for a region of one word on each side only. In a longer
 * region the words agree with each other («το θέμα» → «τα θέματα»), and one
 * of them alone gives a phrase that nobody said.
 */
export function sameStem(ours: string, theirs: string): boolean {
    let stem = 0;
    while (stem < ours.length && stem < theirs.length && ours[stem] === theirs[stem]) stem++;
    return stem >= MIN_STEM_LENGTH && ours.length - stem <= MAX_ENDING_LENGTH && theirs.length - stem <= MAX_ENDING_LENGTH;
}

/** How many times each comparison form is in a list of words. */
export type WordCounts = ReadonlyMap<string, number>;
export const countWords = (tokens: { norm: string }[]): WordCounts => {
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token.norm, (counts.get(token.norm) ?? 0) + 1);
    return counts;
};

/**
 * Whether the minutes' word is a typing error of our word: one letter left
 * out, added or changed. The minutes print their word this one time only, and
 * we never wrote it. The minutes print our word in another place, so the
 * secretary knows it.
 *
 * «ωφελούνται» → «ωελούνται», «Σεπτεμβρίου» → «Σεπτεβρίου». We have no
 * dictionary, so the rule cannot tell a typing error from a word that the
 * speaker said one time («πλειοψηφίας» against «μειοψηφίας» is two letters,
 * and is written). For that reason the rule is narrow, and it finds few
 * words: most of the typing errors that we read change the ending, and
 * sameStem keeps our word there. A name is written all the same.
 */
export function isTypo(ours: string, theirs: string, inOurs: WordCounts, inMinutes: WordCounts): boolean {
    return (inMinutes.get(theirs) ?? 0) <= 1 && !inOurs.has(theirs) && inMinutes.has(ours) && levenshtein(ours, theirs) === 1;
}

export type Correction = FixFromMinutesResult["updateUtterances"][number];
export type CorrectionCounts = FixFromMinutesReport["corrections"];

/**
 * One change of an utterance, on the whitespace split of its text: the pieces
 * [from, to) are replaced by the minutes' words. `from === to` adds the words
 * before the piece `from`; no words removes the pieces.
 */
export type Change = {
    from: number;
    to: number;
    /** The minutes' words as printed. */
    words: string[];
    /** The minutes print the first word as a name or an acronym (see printedAsName): its capital stays. */
    name?: boolean;
    /** For added words: the mark that the minutes print before them (see markAfter), empty when they print none. */
    markBefore?: string;
    /** For added words: the minutes print the word after them in lower case, so that word does not start a sentence. */
    lowerAfter?: boolean;
};

/** An apostrophe belongs to an elided word («απ'», «γι'»); the rest is punctuation around the word. */
const LEADING_PUNCTUATION = /^[^\p{L}\p{N}'’]+/u;
const TRAILING_PUNCTUATION = /[^\p{L}\p{N}'’]+$/u;
/** «Δ.Σ.», «κ.», «Α.»: the dot belongs to the abbreviation. «της.» ends a sentence. */
const ABBREVIATION = /^(?:\p{L}|(?:\p{L}+\.)+\p{L}*)\.$/u;

/** The minutes' word without the punctuation around it; our punctuation outside the span stays. */
export function core(word: string): string {
    const stripped = word.replace(LEADING_PUNCTUATION, "").replace(TRAILING_PUNCTUATION, "");
    const withDot = stripped + ".";
    return word.replace(LEADING_PUNCTUATION, "").startsWith(withDot) && ABBREVIATION.test(withDot) ? withDot : stripped;
}

/** Everything that a piece of text prints after its word: «,», «.», «».», «-». Empty after an abbreviation («κ.»). */
const tail = (piece: string) => piece.replace(LEADING_PUNCTUATION, "").slice(core(piece).length);
/** The mark that separates clauses or sentences after a word of the minutes, or after the pieces that hold no word («ψηφίζουμε . Διευκρινίσεις»). */
export const markAfter = (text: string) => /[.,;·:!?…]+/u.exec(/[\p{L}\p{N}]/u.test(text) ? tail(text) : text)?.[0] ?? "";

/** One mark alone. A run of dots is a gap in the record («Κος ...........:», «στον ……… ελέγχου»), not the punctuation of a word. */
const LONE_MARK = /^(?:[.,;·:!?…]|\.\.\.)$/u;

/**
 * The minutes' words as printed, each with the one mark that the document
 * prints apart from it («κύριοι . Πάμε»). Such a mark is no token: it is in
 * the `skipped` of the word after it. `next` is the minutes' word after the
 * words, when the mark before it belongs to the last of them.
 */
function printedWords(words: StreamToken[], next?: StreamToken): string[] {
    return words.map((word, i) => {
        const mark = (i + 1 < words.length ? words[i + 1] : next)?.skipped ?? "";
        return LONE_MARK.test(mark) && markAfter(word.text) === "" ? word.text + mark : word.text;
    });
}

/** The punctuation that ends a sentence, with any closing quote or bracket after it. A capital after it says nothing. */
const SENTENCE_END = /[.;!?:·…]["'’»”)\]]*$/u;
/** The comparison forms of «κ.», «κύριε», «κα», «κυρία» (see VARIANTS in text.ts): the next word is a name. */
const HONORIFICS: ReadonlySet<string> = new Set(["κ", "κα"]);

/**
 * Whether the minutes print the word as an acronym or as a name: every letter
 * is a capital («ΚΗΦΗ», «Ο.Π.Π.Α.Π.»), or the first letter is a capital and
 * the word does not start a sentence. `previous` is the minutes' word before
 * it. The first word of a turn starts a sentence. A word after an
 * abbreviation or an honorific («κ. Κουτουβίνη», «Α. Παπάζογλου») does not.
 * A full stop that the document prints apart from its word («ψηφίζουμε .
 * Διευκρινίσεις») is not a token, and it ends the sentence all the same.
 *
 * The secretary knows the names of the people, the streets and the bodies of
 * the municipality, and the recogniser writes them from their sound. A
 * spelling of one sound is therefore written for these words only («ΚΗΦΙ» →
 * «ΚΗΦΗ», «Κουτουβήνη» → «Κουτουβίνη», «Αρμάω» → «Αρμάο»). The secretary is
 * also wrong at times: of the 11 such pairs in the three municipalities
 * above, 2 were errors («Άδωνι» → «Άδωνη», «Νεωτέρων» → «Νεοτέρων»).
 */
export function printedAsName(word: StreamToken, previous: StreamToken | undefined): boolean {
    const letters = word.text.replace(/\P{L}+/gu, "");
    if (letters === "" || letters[0] === letters[0].toLowerCase()) return false;
    if (letters.length > 1 && letters === letters.toUpperCase()) return true;
    if (!previous || previous.source !== word.source) return false;
    if (HONORIFICS.has(previous.norm)) return true;
    if (word.skipped !== undefined && SENTENCE_END.test(word.skipped)) return false;
    return !SENTENCE_END.test(previous.text) || core(previous.text).endsWith(".");
}

const hasWord = (piece: string | undefined) => piece !== undefined && /[\p{L}\p{N}]/u.test(piece);
const isCapitalised = (piece: string) => {
    const letter = piece.replace(LEADING_PUNCTUATION, "")[0];
    return letter !== undefined && letter !== letter.toLowerCase();
};
const isAllCapitals = (piece: string) => {
    const letters = piece.replace(/\P{L}+/gu, "");
    return letters.length > 1 && letters === letters.toUpperCase();
};
/** The piece with the case of its first letter changed; the punctuation before the letter stays. */
const withFirstLetter = (piece: string, change: (letter: string) => string) => {
    const leading = LEADING_PUNCTUATION.exec(piece)?.[0] ?? "";
    return piece.length > leading.length ? leading + change(piece[leading.length]) + piece.slice(leading.length + 1) : piece;
};

/**
 * Writes the changes into the utterance text. The words are the minutes'.
 * The punctuation is ours where our words were, and the minutes' where they
 * were not:
 *
 * - Replaced words keep the punctuation before the first of them and after
 *   the last. A word replaced one for one keeps its own punctuation, and
 *   every piece between the words stays («–», «...»). When the minutes print
 *   more words than one, the marks between those words are the minutes'.
 * - A removed word gives its closing mark to the word before it, when that
 *   word has none, and its opening mark to the word after it.
 * - Added words bring the marks that the minutes print between them and after
 *   them. When the minutes print no mark before the added words, the words
 *   continue our sentence: our mark after the word before them moves to
 *   their end. When the minutes print a mark there and we print none, or we
 *   end a sentence where the minutes do not, the minutes' mark is written.
 *
 * A capital follows the sentence. A word that takes the place of our first
 * word of a sentence gets a capital, and so does our word after added words
 * that end a sentence. A word that the minutes print with a capital only
 * because it starts their sentence loses it inside ours.
 */
export function rewriteUtterance(text: string, changes: Change[]): string {
    const pieces = text.match(/\S+/g) ?? [];
    const lower = (piece: string) => withFirstLetter(piece, letter => letter.toLowerCase());
    const upper = (piece: string) => withFirstLetter(piece, letter => letter.toUpperCase());
    // From the end of the text, so that the positions before a change stay valid; at one position the added words go in last.
    const ordered = [...changes].sort((a, b) => b.from - a.from || (b.to - b.from) - (a.to - a.from));
    for (const change of ordered) {
        const { from, to } = change;
        const printed = change.words.filter(word => core(word) !== "");
        const words = printed.map(core);
        if (words.length === 0 && (change.words.length > 0 || to === from)) continue;
        const marks = printed.map(markAfter);
        const inner = (index: number) => words[index] + marks[index];
        const startsSentence = from === 0 || SENTENCE_END.test(pieces[from - 1]);
        if (to === from) {
            const before = hasWord(pieces[from - 1]) ? pieces[from - 1] : undefined;
            const ourMark = before === undefined ? "" : tail(before);
            const theirMark = change.markBefore ?? "";
            let lastMark = marks[marks.length - 1];
            if (before !== undefined && theirMark === "") {
                pieces[from - 1] = before.slice(0, before.length - ourMark.length);
                lastMark = ourMark || lastMark;
            } else if (before !== undefined && ourMark === "") {
                pieces[from - 1] = before + theirMark;
            } else if (before !== undefined && SENTENCE_END.test(ourMark) && !SENTENCE_END.test(theirMark)) {
                pieces[from - 1] = before.slice(0, before.length - ourMark.length) + theirMark;
                if (!SENTENCE_END.test(lastMark)) lastMark = ourMark;
            }
            const added = words.map((word, index) => (index < words.length - 1 ? inner(index) : word + lastMark));
            const afterSentence = from === 0 ? isCapitalised(added[0]) : SENTENCE_END.test(tail(pieces[from - 1]));
            if (afterSentence) added[0] = upper(added[0]);
            else if (!change.name && !isAllCapitals(added[0])) added[0] = lower(added[0]);
            if (hasWord(pieces[from])) {
                if (SENTENCE_END.test(lastMark)) pieces[from] = upper(pieces[from]);
                else if (change.lowerAfter && startsSentence && !isAllCapitals(pieces[from])) pieces[from] = lower(pieces[from]);
            }
            pieces.splice(from, 0, ...added);
            continue;
        }
        const leading = LEADING_PUNCTUATION.exec(pieces[from])?.[0] ?? "";
        const trailing = TRAILING_PUNCTUATION.exec(pieces[to - 1])?.[0] ?? "";
        const ourCapital = isCapitalised(pieces[from]);
        if (words.length === 0) {
            pieces.splice(from, to - from);
            if (trailing && hasWord(pieces[from - 1]) && !TRAILING_PUNCTUATION.test(pieces[from - 1])) pieces[from - 1] += trailing;
            if (from < pieces.length && hasWord(pieces[from])) {
                if (ourCapital && startsSentence) pieces[from] = upper(pieces[from]);
                if (leading && !LEADING_PUNCTUATION.test(pieces[from])) pieces[from] = leading + pieces[from];
            }
            continue;
        }
        const written = words.map((word, index) => (index < words.length - 1 ? inner(index) : word));
        if (ourCapital && startsSentence) written[0] = upper(written[0]);
        else if (!ourCapital && !change.name && !isAllCapitals(written[0])) written[0] = lower(written[0]);
        written[0] = leading + written[0];
        written[written.length - 1] += trailing;
        pieces.splice(from, to - from, ...written);
    }
    return pieces.join(" ");
}

/** The letters and digits of a word as printed, folded: without the spelling variants of the comparison form («μ» is not «με»). */
const letters = (token: StreamToken) => foldText(token.text).replace(/[^\p{L}\p{N}]+/gu, "");

/** The comparison form of «ευρώ»: the secretary prints «€», which is not a word, or the number alone. */
const CURRENCY = "ευρω";
/**
 * The number words that inflect, folded, in every gender and case. The
 * comparison form has digits for the neuter forms only (see normalizeToken),
 * and it stays so because the alignment depends on it. The forms of «ένας»
 * are left out.
 */
const INFLECTED_NUMBER_WORDS: ReadonlySet<string> = new Set([
    // «τρεις» and «τέσσερις», alone and in «δεκατρείς», «δεκατέσσερις».
    ...["τρεισ", "τρια", "τριων", "τεσσερισ", "τεσσερα", "τεσσαρεσ", "τεσσαρα", "τεσσαρων"].flatMap(form => [form, `δεκα${form}`]),
    "εκατον",
    // «διακόσιοι», «διακόσιες», «διακόσια», «διακοσίων», «διακόσιους».
    ...["διακοσι", "τριακοσι", "τετρακοσι", "πεντακοσι", "εξακοσι", "εφτακοσι", "επτακοσι", "οχτακοσι", "οκτακοσι", "εννιακοσι", "εννεακοσι", "χιλι"]
        .flatMap(stem => ["οι", "εσ", "α", "ων", "ουσ"].map(ending => stem + ending)),
    // «χιλιάδα», «χιλιάδας», «χιλιάδες», «χιλιάδων».
    ...["χιλιαδ", "εκατονταδ", "δεκαδ"].flatMap(stem => ["α", "ασ", "εσ", "ων"].map(ending => stem + ending)),
    // «εκατομμύριο», «εκατομμύρια», «εκατομμυρίου», «εκατομμυρίων».
    ...["εκατομμυρι", "εκατομυρι", "δισεκατομμυρι", "δισεκατομυρι", "τρισεκατομμυρι", "τρισεκατομυρι"]
        .flatMap(stem => ["ο", "α", "ου", "ων"].map(ending => stem + ending)),
]);
/**
 * Whether the word is a figure: it holds a digit, it is a cardinal number word
 * in any gender or case («δεκαπέντε», «τριακόσιες», «διακόσιους»), it is
 * «χιλιάδα», «εκατοντάδα», «δεκάδα» or «εκατομμύριο» and its multiples in any
 * case, or it is «ευρώ». The forms of «ένας» («ένα», «μια», «ενός») are the
 * article far more often than the number, and they do not count.
 */
export function isFigure(token: StreamToken): boolean {
    return /\p{N}/u.test(token.text) || token.norm === CURRENCY || (/^\p{N}+$/u.test(token.norm) && token.norm !== "1") || INFLECTED_NUMBER_WORDS.has(letters(token));
}

/** The comparison forms of the short forms that a secretary prints with one dot: «παρ.», «αρ.», «χιλ.», «βλ.». */
const SHORT_FORMS: ReadonlySet<string> = new Set(["παρ", "αρ", "αριθ", "αριθμ", "αρθ", "χιλ", "εκατ", "χλμ", "τμ", "βλ", "δηλ", "σελ", "τηλ", "πχ", "κλπ", "κτλ", "κοκ"]);
/** Whether the minutes print an abbreviation: letters with two or more dots («τ.μ.», «κ.λπ.», «Δ.Σ.»), one letter and a dot («Α.»), or a short form. */
export function isAbbreviation(token: StreamToken): boolean {
    const word = token.text.replace(LEADING_PUNCTUATION, "").replace(/[^\p{L}\p{N}.'’]+$/u, "");
    if (/^(?:\p{L}{1,4}\.){2,}\p{L}{0,3}$/u.test(word) || /^(?:\p{L}{1,4}\.)+\p{L}{1,3}$/u.test(word) || /^\p{L}\.$/u.test(word)) return true;
    return SHORT_FORMS.has(letters(token)) && (word.endsWith(".") || !/[αεηιουω]/u.test(letters(token)));
}

/** A letter and a full stop, with nothing but punctuation after them: «Αλ.», «Ευθ.,», «Συν.)». */
const ENDS_IN_FULL_STOP = /\p{L}\.[^\p{L}\p{N}]*$/u;
const ENDS_IN_VOWEL = /[αεηιουω]$/u;
/**
 * Whether the minutes print the first letters of our words and a full stop in
 * their place. The letters end in a consonant, as a Greek abbreviation does:
 * «θέμα.» at the end of a sentence is not short for «θέματα».
 *
 * A secretary shortens a word that the speaker said in full. In the minutes
 * of Ηράκλειο Αττικής the names of private persons are printed this way («του
 * Αλ. και της Ευθ.» for «του Αλκιβιάδη και της Ευθυμίας»), and so are «Ελ.
 * Συν.» for «Ελεγκτικού Συνεδρίου» and «υποπαρ.» for «υποπαράγραφος»: 18 of
 * the 412 changed words of one meeting. The rule holds for a name too. The
 * text layer can split the short form («αρ ιθ.» for «αριθ.»), so the letters
 * of every word of each side count together. It can print the full stop apart
 * too («Στ . Αρ.»): the full stop is then in the punctuation that `after`, the
 * minutes' word after the short form, has before it.
 */
export function isShortFor(theirs: StreamToken[], ours: StreamToken[], after: StreamToken | undefined): boolean {
    if (theirs.length === 0) return false;
    if (!ENDS_IN_FULL_STOP.test(theirs[theirs.length - 1].text) && !after?.skipped?.startsWith(".")) return false;
    const short = theirs.map(letters).join("");
    const full = ours.map(letters).join("");
    return short.length < full.length && full.startsWith(short) && !ENDS_IN_VOWEL.test(short);
}

/**
 * Whether the minutes print the first letter of each of our words as one word
 * in capital letters: «ΤΑΠ» for «τέλος ακίνητης περιουσίας», «ΟΤ» for
 * «οικοδομικό τετράγωνο». The speaker said the words; the secretary wrote the
 * acronym. With full stops («Ο.Τ.») the word is an abbreviation already.
 */
export function isInitialsOf(theirs: StreamToken[], ours: StreamToken[]): boolean {
    return theirs.length === 1 && ours.length > 1 && isAllCapitals(theirs[0].text) && letters(theirs[0]) === ours.map(word => letters(word)[0] ?? "").join("");
}

/** Whether every letter of the word is Latin («email», «First»). A Greek word with one Latin look-alike letter is not. */
const isLatin = (token: StreamToken) => /^[a-z]+$/i.test(token.text.replace(/\P{L}+/gu, ""));

/** The words of the Greek language that are one letter, folded. */
const ONE_LETTER_WORDS: ReadonlySet<string> = new Set(["η", "ο", "α", "ω", "ε"]);
/** How an agenda heading or a decision heading starts, as the minutes print it inside a turn. */
const HEADING = /^(?:ΘΕΜΑ|Η\.Δ\.|ΑΡΙΘΜ)/u;
/**
 * Whether the minutes' word is an artefact of the document and not speech: a
 * letter that pdf.js split from its word in a justified line («μ πορούμε»,
 * «τ ης»), or the start of a heading («ΘΕΜΑ 10ο Η.Δ. Έγκριση…»).
 */
export function isArtefact(token: StreamToken): boolean {
    const word = letters(token);
    return (word.length === 1 && /\p{L}/u.test(word) && !ONE_LETTER_WORDS.has(word)) || HEADING.test(token.text.replace(LEADING_PUNCTUATION, ""));
}

/**
 * The comparison forms of the words that carry the talk and not its content.
 * The minutes add them and drop them freely: on the two Παπάγου meetings that
 * we read before their review the minutes add «λοιπόν» 59 times and «έτσι» 27
 * times. Of the 242 regions where one side has such words and the other side
 * has nothing, 3 moved an utterance closer to its reviewed text. We do not
 * know which side is right, and the change has no value: our text stays.
 */
const DISCOURSE_WORDS: ReadonlySet<string> = new Set([
    "λοιπον", "ετσι", "δηλαδη", "ε", "α", "εε", "ααα", "ναι", "οχι", "ενταξει", "ωραια", "τωρα", "και", "αρα", "μαλιστα", "μα", "ρε", "ντε",
    "ακουστε", "κοιταξτε", "παρακαλω", "ευχαριστω",
]);

const isShort = (token: StreamToken) => phoneticKey(token.text).length < MIN_PHONETIC_KEY_LENGTH;
/** One short word against another word, where the minutes do not print a name or an acronym (see MIN_PHONETIC_KEY_LENGTH). */
function shortWordPair(ours: StreamToken, theirs: StreamToken, previous: StreamToken | undefined): boolean {
    return (isShort(ours) || isShort(theirs)) && !printedAsName(theirs, previous);
}

/**
 * Why our text stays in a difference region, or null when the minutes' words
 * are written. `ours` and `theirs` are the words of the region on each side.
 *
 * One short word that only one side has stays as we have it. The minutes add
 * such a word where the speaker did not say it («άμα ψάξουμε» → «άμα θα
 * ψάξουμε») and drop it where the speaker did («Με ενημέρωσε ότι δεν θα
 * έρθει» → «Με ενημέρωσε δεν θα έρθει»). With «δεν» the sentence says the
 * opposite: «Όχι, δεν θέλω να πω κάτι άλλο» → «Όχι, θέλω να πω κάτι άλλο». On
 * the two Παπάγου meetings that we read before their review, about 225
 * regions were one such word, and 5 of them moved an utterance closer to its
 * reviewed text.
 */
export function keepsOurs(ours: StreamToken[], theirs: StreamToken[], previous: StreamToken | undefined, after?: StreamToken): "length" | "figure" | "notation" | "artefact" | "discourse" | "short word" | "ending" | null {
    if (Math.max(ours.length, theirs.length) > MAX_REGION_TOKENS) return "length";
    if (ours.some(isFigure) || theirs.some(isFigure)) return "figure";
    if (theirs.some(isAbbreviation) || isShortFor(theirs, ours, after) || isInitialsOf(theirs, ours)) return "notation";
    if (ours.length > 0 && theirs.length > 0 && ours.some(isLatin) !== theirs.some(isLatin)) return "notation";
    if (theirs.some(isArtefact)) return "artefact";
    const oneSide = ours.length === 0 ? theirs : theirs.length === 0 ? ours : null;
    if (oneSide?.every(token => DISCOURSE_WORDS.has(token.norm))) return "discourse";
    if (ours.length === 1 && theirs.length === 1 && shortWordPair(ours[0], theirs[0], previous)) return "short word";
    if (ours.length + theirs.length === 1 && isShort(ours[0] ?? theirs[0])) return "short word";
    if (ours.length === 1 && theirs.length === 1 && sameStem(ours[0].norm, theirs[0].norm) && !printedAsName(theirs[0], previous)) return "ending";
    return null;
}

/**
 * Applies the rules to every difference region. The minutes' words are
 * written when the region sits between two equal words, the minutes' words
 * belong to one turn that passes the gate, our words belong to one utterance,
 * and no exception keeps our text (see keepsOurs).
 *
 * In a region with the same number of words on both sides the words are
 * written pair by pair. A pair of two written forms of one word (see
 * sameWord) or of two inflections that sound the same (see
 * sameSoundInflection) is left as we wrote it, and so is a pair where the
 * minutes print a short form of our word (see isShortFor). So is a pair that
 * the minutes do not print as a name and that is two spellings of one sound
 * (see sameSoundSpelling) or a typing error of the minutes (see isTypo). Such
 * a pair does not stop the other pairs of its region.
 *
 * Words that only the minutes have go into the utterance of the equal word
 * before them. They go into the utterance of the equal word after them when
 * only that word is in the same turn, or when they start a sentence of the
 * minutes between two utterances. Words that only we have are removed, unless they are every word
 * of their utterance. A region that is left alone is counted.
 */
export function correctFromTurns(turns: Turn[], utterances: TimedUtterance[], matching: Matching, gate?: number): { corrections: Correction[]; counts: CorrectionCounts } {
    const { ours, minutes, alignment } = matching;
    const counts: CorrectionCounts = { utterancesChanged: 0, substitutions: 0, insertions: 0, deletions: 0, insertionsSkipped: 0, deletionsSkipped: 0 };
    const byUtterance = new Map<number, { changes: Change[]; turnIndex: number }>();
    const inOurs = countWords(ours);
    const inMinutes = countWords(minutes);

    /** The turn a region belongs to: that of its minutes words, else of the aligned word before it. */
    const turnOf = (edit: Edit): number | null => {
        if (edit.bEnd > edit.bStart) {
            const first = minutes[edit.bStart].source;
            return minutes[edit.bEnd - 1].source === first ? first : null;
        }
        const before = edit.aStart > 0 ? alignment.aToB[edit.aStart - 1] : -1;
        return before >= 0 ? minutes[before].source : null;
    };

    for (const edit of alignment.edits) {
        const turnIndex = turnOf(edit);
        if (turnIndex === null || !passesGate(matching.turns[turnIndex], gate)) continue;
        const ourWords = ours.slice(edit.aStart, edit.aEnd);
        const theirWords = minutes.slice(edit.bStart, edit.bEnd);
        // «εν τάξει» against «εντάξει», «μπορούμε» against «μ πορούμε»: the same letters spaced differently are a style or a split word.
        if (ourWords.map(letters).join("") === theirWords.map(letters).join("")) continue;
        const paired = ourWords.length === theirWords.length;
        const pairs = paired ? ourWords.map((word, i) => ({ word, theirs: theirWords[i], previous: minutes[edit.bStart + i - 1], after: minutes[edit.bStart + i + 1] })) : [];
        const differing = pairs.filter(({ word, theirs, previous, after }) => !sameWord(word.norm, theirs.norm) && !sameSoundInflection(word.norm, theirs.norm) && !isShortFor([theirs], [word], after)
            && !((sameSoundSpelling(word.norm, theirs.norm) || isTypo(word.norm, theirs.norm, inOurs, inMinutes)) && !printedAsName(theirs, previous)));
        if (paired && differing.length === 0) continue;

        const skip = () => {
            counts.insertionsSkipped += theirWords.length;
            counts.deletionsSkipped += ourWords.length;
        };
        const bounded = edit.aStart > 0 && edit.aEnd < ours.length
            && alignment.aToB[edit.aStart - 1] === edit.bStart - 1 && alignment.aToB[edit.aEnd] === edit.bEnd;
        if (!bounded || keepsOurs(ourWords, theirWords, minutes[edit.bStart - 1], minutes[edit.bEnd]) !== null) {
            skip();
            continue;
        }
        const add = (utteranceIndex: number, changes: Change[]) => {
            const entry = byUtterance.get(utteranceIndex) ?? { changes: [], turnIndex };
            entry.changes.push(...changes);
            byUtterance.set(utteranceIndex, entry);
        };
        // Replaced words keep our punctuation after the last of them; added words bring the minutes' (see below).
        const printed = printedWords(theirWords);
        const name = theirWords.length > 0 && printedAsName(theirWords[0], minutes[edit.bStart - 1]);

        if (ourWords.length === 0) {
            // The equal words on the two sides of the added words.
            const before = ours[edit.aStart - 1];
            const after = ours[edit.aEnd];
            const inTurnBefore = minutes[edit.bStart - 1].source === turnIndex;
            const inTurnAfter = minutes[edit.bEnd].source === turnIndex;
            const markBefore = markAfter(theirWords[0].skipped ?? "") || markAfter(minutes[edit.bStart - 1].text);
            const lowerAfter = inTurnAfter && !isCapitalised(minutes[edit.bEnd].text);
            // Between two utterances the words go to the next one when they start a sentence of the minutes.
            const startNext = inTurnAfter && (!inTurnBefore || (before.source !== after.source && SENTENCE_END.test(markBefore)));
            const added = printedWords(theirWords, inTurnAfter ? minutes[edit.bEnd] : undefined);
            if (startNext) add(after.source, [{ from: after.index, to: after.index, words: added, name, markBefore: inTurnBefore ? markBefore : ".", lowerAfter }]);
            else if (inTurnBefore) add(before.source, [{ from: before.index + 1, to: before.index + 1, words: added, name, markBefore, lowerAfter }]);
            else {
                skip();
                continue;
            }
            counts.insertions += theirWords.length;
            continue;
        }

        const utteranceIndex = ourWords[0].source;
        const first = edit.aStart === 0 || ours[edit.aStart - 1].source !== utteranceIndex;
        const last = edit.aEnd === ours.length || ours[edit.aEnd].source !== utteranceIndex;
        if (ourWords[ourWords.length - 1].source !== utteranceIndex || (theirWords.length === 0 && first && last)) {
            skip();
            continue;
        }
        if (theirWords.length === 0) {
            add(utteranceIndex, [{ from: ourWords[0].index, to: ourWords[ourWords.length - 1].index + 1, words: [] }]);
            counts.deletions += ourWords.length;
        } else if (paired) {
            add(utteranceIndex, differing.map(pair => ({ from: pair.word.index, to: pair.word.index + 1, words: [pair.theirs.text], name: printedAsName(pair.theirs, pair.previous) })));
            counts.substitutions++;
        } else {
            add(utteranceIndex, [{ from: ourWords[0].index, to: ourWords[ourWords.length - 1].index + 1, words: printed, name }]);
            counts.substitutions++;
        }
    }

    const corrections: Correction[] = [];
    for (const [utteranceIndex, { changes, turnIndex }] of byUtterance) {
        const utterance = utterances[utteranceIndex];
        const text = rewriteUtterance(utterance.text, changes);
        if (text === utterance.text) continue;
        const turn = turns[turnIndex];
        corrections.push({ utteranceId: utterance.utteranceId, text, markUncertain: false, source: { page: turn.page, label: turn.label, turnIndex: turn.index } });
        counts.utterancesChanged++;
    }
    return { corrections, counts };
}

import { alignStreams, type Alignment } from "./align.js";
import { normalizeToken, restoreGreekLetters, tokenize, type Token } from "./text.js";
import type { Turn } from "./turns.js";

/**
 * The minutes' turns against our timed utterances: the two token streams,
 * their alignment, and what it says about each utterance and each turn.
 */

/**
 * The verbatim gate: the share of a turn's words found in our transcript, in
 * order, under which the turn is a paraphrase and corrects nothing. A starting
 * value: the backtest (docs/minutes-correction.md) sets it from reviewed meetings.
 */
export const VERBATIM_GATE = 0.6;

export type TimedUtterance = {
    utteranceId: string;
    text: string;
    start: number;
    end: number;
    speakerTagId: string | null;
    /** The speaker the request carries for the segment, from any method. */
    speakerId: string | null;
};

/** A token of a stream with where it came from. */
export type StreamToken = Token & { source: number };

export type UtteranceMatch = {
    tokens: number;
    /** Tokens with an equal token in the minutes. */
    matched: number;
    /** Matched tokens per turn. An utterance whose words fall in two turns counts in both, each for its words. */
    byTurn: Map<number, number>;
};

export type TurnMatch = {
    tokens: number;
    matched: number;
    /** matched / tokens; 0 for an empty turn. */
    matchRate: number;
};

export type Matching = {
    ours: StreamToken[];
    minutes: StreamToken[];
    alignment: Alignment;
    utterances: UtteranceMatch[];
    turns: TurnMatch[];
};

export function buildStream(parts: { text: string }[]): StreamToken[] {
    return parts.flatMap((part, source) => tokenize(part.text).map(token => ({ ...token, source })));
}

/** A first piece: letters, with nothing but punctuation before them. */
const OPENS_WORD = /^[^\p{L}\p{N}]*\p{L}+$/u;
/** A last piece: letters, with nothing but punctuation after them. */
const CLOSES_WORD = /^\p{L}+[^\p{L}\p{N}]*$/u;
/** One letter and a full stop or an apostrophe: «ν.» for «νόμος», «Λ.» for «Λεωφόρος», «ν’» for «να». */
const SHORTENED_WORD = /^\p{L}[.'’᾽´΄]/u;
const ACCENT = /\u0301/g;

const lettersOf = (text: string) => text.replace(/[^\p{L}]+/gu, "");

/**
 * True when the two pieces can be the two halves of one printed word. They
 * cannot when the result has two accents («ανά χείρας», «περί ορισμού»), has
 * letters of two scripts («στο open»), or has a capital letter after a small
 * one («τη Λ. Κηφισίας»). Two single capital letters are the letters of a
 * spaced-out heading («Α Π Ο Σ Π Α Σ Μ Α»). One letter with a full stop is an
 * abbreviation («το ν. 4555»), and one letter with an apostrophe is a word
 * with its vowel cut («που ν’ ανταποκρίνεται»).
 */
function canBeOneWord(first: string, second: string): boolean {
    if (!OPENS_WORD.test(first) || !CLOSES_WORD.test(second) || SHORTENED_WORD.test(second)) return false;
    const [head, tail] = [lettersOf(first), lettersOf(second)];
    if (head.length === 1 && tail.length === 1 && head + tail === (head + tail).toUpperCase()) return false;
    const word = head + tail;
    if ((word.normalize("NFD").match(ACCENT) ?? []).length > 1) return false;
    if (/\p{Script=Greek}/u.test(word) && /\p{Script=Latin}/u.test(word)) return false;
    return !(/\p{Ll}$/u.test(head) && /^\p{Lu}/u.test(tail));
}

/**
 * Joins the pieces of a word that the text layer of the PDF split: «ού τε»,
 * «άρ θρων», «παράδει γμα», «μ πορούμε». Two words in a row are one split word
 * when their letters together are a word that we wrote or that the minutes
 * print in another place, we never wrote at least one of the two pieces, and
 * the two pieces can be one printed word (see canBeOneWord).
 *
 * We have no dictionary: the transcript is the word list. A piece is almost
 * never a word («ού», «θρων», «γμα»), and two words in a row that give a third
 * word («παρά» and «δείγμα») are both in the transcript, so they stay apart.
 * Left apart, the pieces go into the transcript as the minutes print them.
 */
export function joinSplitWords(minutes: StreamToken[], ours: ReadonlySet<string>): StreamToken[] {
    const words = new Set([...ours, ...minutes.map(token => token.norm)]);
    const out: StreamToken[] = [];
    for (const token of minutes) {
        const before = out[out.length - 1];
        const adjacent = before !== undefined && before.source === token.source && token.index === before.index + 1 && token.skipped === undefined
            && canBeOneWord(before.text, token.text);
        const text = adjacent ? before.text + token.text : "";
        const norm = normalizeToken(text);
        if (adjacent && words.has(norm) && !(ours.has(before.norm) && ours.has(token.norm))) out[out.length - 1] = { ...before, text, norm, index: token.index };
        else out.push(token);
    }
    return out;
}

/**
 * The words of the minutes as the aligner and the corrections read them: each
 * word in Greek letters only (see restoreGreekLetters), and the pieces of a
 * split word joined (see joinSplitWords). A word of this stream can go into
 * the transcript, so an error of the document's text layer must not be in it.
 */
export function buildMinutesStream(turns: { text: string }[], ours: StreamToken[]): StreamToken[] {
    const restored = buildStream(turns).map(token => {
        const text = restoreGreekLetters(token.text);
        return text === token.text ? token : { ...token, text, norm: normalizeToken(text) };
    });
    return joinSplitWords(restored, new Set(ours.map(token => token.norm)));
}

/** Aligns and reads the alignment back per utterance and per turn. */
export function matchMinutes(turns: Turn[], utterances: TimedUtterance[]): Matching {
    const ours = buildStream(utterances);
    const minutes = buildMinutesStream(turns, ours);
    const alignment = alignStreams(ours.map(t => t.norm), minutes.map(t => t.norm));

    const utteranceMatches: UtteranceMatch[] = utterances.map(() => ({ tokens: 0, matched: 0, byTurn: new Map() }));
    ours.forEach((token, i) => {
        const match = utteranceMatches[token.source];
        match.tokens++;
        const j = alignment.aToB[i];
        if (j < 0) return;
        match.matched++;
        const turnIndex = minutes[j].source;
        match.byTurn.set(turnIndex, (match.byTurn.get(turnIndex) ?? 0) + 1);
    });

    const turnMatches: TurnMatch[] = turns.map(() => ({ tokens: 0, matched: 0, matchRate: 0 }));
    minutes.forEach((token, j) => {
        const match = turnMatches[token.source];
        match.tokens++;
        if (alignment.bToA[j] >= 0) match.matched++;
    });
    for (const match of turnMatches) match.matchRate = match.tokens === 0 ? 0 : match.matched / match.tokens;

    return { ours, minutes, alignment, utterances: utteranceMatches, turns: turnMatches };
}

/** The turn passes the verbatim gate: its words are our words, in order, often enough to trust its spelling. */
export const passesGate = (turn: TurnMatch, gate = VERBATIM_GATE): boolean => turn.matched > 0 && turn.matchRate >= gate;

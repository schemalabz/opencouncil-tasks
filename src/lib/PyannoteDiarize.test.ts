import { describe, it, expect } from 'vitest';
import { inspect } from 'node:util';
import { isValidMatch, PLACEHOLDER_VOICEPRINT_LABEL, PYANNOTE_ERROR_FIELD_MAX_CHARS, PyannoteHttpError, pickDiarizationTimeline } from './PyannoteDiarize.js';
import { Diarization } from '../types.js';

const overlapping: Diarization = [
    { start: 0, end: 6, speaker: 'A' },
    { start: 5, end: 10, speaker: 'B' },
];
const exclusive: Diarization = [
    { start: 0, end: 5.5, speaker: 'A' },
    { start: 5.5, end: 10, speaker: 'B' },
];

describe('pickDiarizationTimeline', () => {
    it('prefers the exclusive timeline when present', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping, exclusiveDiarization: exclusive })).toBe(exclusive);
    });

    it('falls back to the overlapping timeline when exclusiveDiarization is missing', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping })).toBe(overlapping);
    });

    it('falls back to the overlapping timeline when exclusiveDiarization is empty', () => {
        expect(pickDiarizationTimeline({ diarization: overlapping, exclusiveDiarization: [] })).toBe(overlapping);
    });
});

describe('isValidMatch', () => {
    it('accepts a match on a real voiceprint at or above the threshold', () => {
        expect(isValidMatch({ match: 'anna', confidence: { anna: 50, babis: 10 } }, 50)).toBe(true);
    });

    it('rejects a match below the threshold, and no match at all', () => {
        expect(isValidMatch({ match: 'anna', confidence: { anna: 49 } }, 50)).toBe(false);
        expect(isValidMatch({ match: null, confidence: {} }, 50)).toBe(false);
        expect(isValidMatch(undefined, 50)).toBe(false);
    });

    it('rejects a match on the placeholder voiceprint of a request without voiceprints', () => {
        expect(isValidMatch({ match: PLACEHOLDER_VOICEPRINT_LABEL, confidence: { [PLACEHOLDER_VOICEPRINT_LABEL]: 99 } }, 50)).toBe(false);
    });
});

describe('PyannoteHttpError', () => {
    it('adds the message field of a JSON answer to the status', () => {
        const error = new PyannoteHttpError(402, 'Payment Required', '{"message":"quota"}');
        expect(error.message).toBe('pyannote answered HTTP 402 Payment Required: quota');
    });

    it('adds the detail field of a JSON answer to the status', () => {
        const error = new PyannoteHttpError(404, 'Not Found', '{"detail":"Job not found"}');
        expect(error.message).toBe('pyannote answered HTTP 404 Not Found: Job not found');
    });

    it('gives the status only for a detail that is not a string', () => {
        const body = JSON.stringify({ detail: [{ msg: 'invalid', input: { url: 'https://clips.invalid/a.mp3' } }] });
        expect(new PyannoteHttpError(422, 'Unprocessable Entity', body).message).toBe('pyannote answered HTTP 422 Unprocessable Entity');
    });

    it(`gives a field of at most ${PYANNOTE_ERROR_FIELD_MAX_CHARS} characters, and nothing of a longer one`, () => {
        expect(PYANNOTE_ERROR_FIELD_MAX_CHARS).toBeLessThanOrEqual(200);
        const atBound = 'q'.repeat(PYANNOTE_ERROR_FIELD_MAX_CHARS);
        const overBound = `${'q'.repeat(PYANNOTE_ERROR_FIELD_MAX_CHARS - 20)} https://clips.invalid/a.mp3`;
        expect(overBound.length).toBeGreaterThan(PYANNOTE_ERROR_FIELD_MAX_CHARS);

        expect(new PyannoteHttpError(400, 'Bad Request', JSON.stringify({ message: atBound })).message).toContain(atBound);
        expect(new PyannoteHttpError(400, 'Bad Request', JSON.stringify({ message: overBound })).message).toBe('pyannote answered HTTP 400 Bad Request');
    });

    it('gives the status only for an answer that is not JSON, or empty', () => {
        expect(new PyannoteHttpError(502, 'Bad Gateway', '<html>https://clips.invalid/a.mp3</html>').message).toBe('pyannote answered HTTP 502 Bad Gateway');
        expect(new PyannoteHttpError(500, '', '').message).toBe('pyannote answered HTTP 500');
    });

    it('keeps no part of the body in its own properties', () => {
        const error = new PyannoteHttpError(422, 'Unprocessable Entity', JSON.stringify({ detail: 'invalid', input: { voiceprint: 'V'.repeat(2000) } }));
        expect(Object.values(error)).not.toContainEqual(expect.stringMatching(/V{20}/));
        expect(inspect(error)).not.toMatch(/V{20}/);
    });
});

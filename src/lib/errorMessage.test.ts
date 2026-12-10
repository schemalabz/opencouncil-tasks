import { describe, it, expect } from 'vitest';
import { createServer } from 'node:net';
import { errorMessage } from './errorMessage.js';

/** A port on localhost that nothing listens on: bound, then released. */
async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    await new Promise(resolve => server.close(resolve));
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
}

describe('errorMessage', () => {
    it('adds the reason of a refused connection, and not the URL', async () => {
        const port = await closedPort();
        const error = await fetch(`http://localhost:${port}/geocode?key=SECRETKEY`).catch((e: unknown) => e);

        const text = errorMessage(error);

        expect(text).toMatch(/^fetch failed \(.*ECONNREFUSED.*\)$/);
        expect(text).not.toContain('SECRETKEY');
        expect(text).not.toContain('/geocode');
    });

    it('keeps the message of a cause that has one', () => {
        const error = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.1:443') });
        expect(errorMessage(error)).toBe('fetch failed (connect ECONNREFUSED 10.0.0.1:443)');
    });

    it('uses the code of a cause without a message, or else the messages of its errors', () => {
        const coded = Object.assign(new AggregateError([new Error('connect ECONNREFUSED ::1:443')]), { code: 'ECONNREFUSED' });
        expect(errorMessage(new TypeError('fetch failed', { cause: coded }))).toBe('fetch failed (ECONNREFUSED)');

        const uncoded = new AggregateError([new Error('connect ECONNREFUSED ::1:443'), new Error('connect ECONNREFUSED 127.0.0.1:443')]);
        expect(errorMessage(new TypeError('fetch failed', { cause: uncoded }))).toBe('fetch failed (connect ECONNREFUSED ::1:443, connect ECONNREFUSED 127.0.0.1:443)');
    });

    it('does not repeat a reason that a wrapper already put into its message', () => {
        const http = new Error('Failed to start identification job: pyannote answered HTTP 400 Bad Request: invalid url', {
            cause: new Error('pyannote answered HTTP 400 Bad Request: invalid url'),
        });
        expect(errorMessage(http)).toBe('Failed to start identification job: pyannote answered HTTP 400 Bad Request: invalid url');

        const refused = new Error('Failed to start identification job: fetch failed (connect ECONNREFUSED 127.0.0.1:1)', {
            cause: new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:1') }),
        });
        expect(errorMessage(refused)).toBe('Failed to start identification job: fetch failed (connect ECONNREFUSED 127.0.0.1:1)');
    });

    it('gives the message alone when there is no reason, and the text of a value that is not an Error', () => {
        expect(errorMessage(new Error('HTTP 500'))).toBe('HTTP 500');
        expect(errorMessage(new TypeError('fetch failed', { cause: new Error('') }))).toBe('fetch failed');
        expect(errorMessage('text')).toBe('text');
    });
});

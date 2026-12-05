import { describe, expect, it } from 'vitest';
import { redactCallbackToken } from './redact.js';

describe('redactCallbackToken', () => {
    it('drops the token from a request\'s callback URL, keeping the path and other params', () => {
        const input = { youtubeUrl: 'y', callbackUrl: 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/ts1?token=secret&x=1' };
        const out = redactCallbackToken(input);
        expect(out).toEqual({ youtubeUrl: 'y', callbackUrl: 'https://opencouncil.gr/api/cities/chania/meetings/aug24_2026/taskStatuses/ts1?x=1' });
        expect(input.callbackUrl).toContain('token=secret');
    });

    it('leaves anything without a token untouched, by identity', () => {
        for (const input of [null, 'text', [1], { callbackUrl: 'not a url' }, { callbackUrl: 'https://x/y' }, { other: 1 }]) {
            expect(redactCallbackToken(input)).toBe(input);
        }
    });
});

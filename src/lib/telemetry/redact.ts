/**
 * A task request without its callback token. The token authorizes posting results for
 * one task status and never expires, so recordings and logs must not carry it; the
 * path stays, since tasks read city and meeting from it.
 */
export function redactCallbackToken<T>(input: T): T {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const callbackUrl = (input as { callbackUrl?: unknown }).callbackUrl;
    if (typeof callbackUrl !== 'string') return input;
    let url: URL;
    try {
        url = new URL(callbackUrl);
    } catch {
        return input;
    }
    if (!url.searchParams.has('token')) return input;
    url.searchParams.delete('token');
    return { ...input, callbackUrl: url.toString() };
}

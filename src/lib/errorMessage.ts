/**
 * The text of a failed call: its message, and the reason of its cause. fetch
 * says only "fetch failed", and keeps the reason in the cause. A refused
 * connection to a host with more than one address gives an AggregateError
 * without a message, so the reason is then its code or its errors. A wrapper
 * that already holds the reason in its message gets it once.
 */
export function errorMessage(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const reason = causeReason(error.cause);
    return reason && !error.message.includes(reason) ? `${error.message} (${reason})` : error.message;
}

function causeReason(cause: unknown): string {
    if (!(cause instanceof Error)) return '';
    if (cause.message) return cause.message;
    if ('code' in cause && typeof cause.code === 'string') return cause.code;
    if (cause instanceof AggregateError) {
        return cause.errors.map(e => e instanceof Error ? e.message : String(e)).filter(Boolean).join(', ');
    }
    return '';
}

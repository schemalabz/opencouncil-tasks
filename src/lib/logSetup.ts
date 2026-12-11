// Imported first by the server, so that it runs before any other module's
// top-level code can log.
import { enableLogPersistence } from './logPersistence.js';
import { createLogger, structureConsole } from './structuredConsole.js';

/** The warning as Node's own printer prints it, without the process id. */
function warningText(warning: Error & { code?: unknown; detail?: unknown }): string {
    const code = typeof warning.code === 'string' ? `[${warning.code}] ` : '';
    const detail = typeof warning.detail === 'string' ? `\n${warning.detail}` : '';
    return `${code}${warning.name}: ${warning.message}${detail}`;
}

if (process.env.LOG_FORMAT === 'json') {
    structureConsole(createLogger());
    // Node's own printer writes a process warning through console.error, which
    // would make it an error record. No other module has run yet, so the
    // listeners are Node's: there are none under --no-warnings.
    const nodePrinters = process.listeners('warning');
    if (nodePrinters.length > 0) {
        for (const printer of nodePrinters) process.off('warning', printer);
        process.on('warning', warning => console.warn(warningText(warning)));
    }
}
enableLogPersistence();

import { execFileSync } from 'child_process';
import os from 'os';

let cached: string | undefined;

/** Who is running this checkout: its git user, else the OS user. Recorded on eval and CLI runs, never on server runs. */
export function whoAmI(): string {
    if (cached === undefined) {
        let name = '';
        try {
            name = execFileSync('git', ['config', 'user.name'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        } catch { /* no git, or no user configured */ }
        if (!name) {
            try { name = os.userInfo().username; } catch { name = 'unknown'; }
        }
        cached = name;
    }
    return cached;
}

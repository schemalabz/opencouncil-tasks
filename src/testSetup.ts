// Tests must never reach a real archive or platform. The code loads the repo .env (which holds
// production Langfuse keys) and a dev shell may export an archive or PostHog token; dotenv never
// overrides a variable that is already set, so blanking them here wins. A test that needs a sink
// sets its own. Storage too: a .env copied from .env.example holds a placeholder endpoint that
// is not a URL, and tests of "no storage configured" would otherwise read it.
for (const name of ['TELEMETRY_SINKS', 'ARCHIVE_URL', 'ARCHIVE_READ_URLS', 'ARCHIVE_PUBLISH_URL', 'DO_SPACES_ENDPOINT', 'DO_SPACES_BUCKET', 'DO_SPACES_PATH_STYLE', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'POSTHOG_PROJECT_TOKEN', 'POSTHOG_PERSONAL_API_KEY', 'DISCORD_ALERT_WEBHOOK']) {
    process.env[name] = '';
}

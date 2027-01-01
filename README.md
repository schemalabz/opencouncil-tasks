# OpenCouncil Tasks

Backend task processing service for the [OpenCouncil](https://github.com/schemalabz/opencouncil) platform. This service handles various audio, video, and content processing tasks through both a REST API and CLI interface.

## 🎯 Supported Tasks

The server supports the following processing tasks:

### Content Processing
- [`processAgenda`](src/tasks/processAgenda.ts) - Extracts and structures agenda information from documents (PDF, or `.docx` converted to HTML first)
- [`fixTranscript`](src/tasks/fixTranscript.ts) - Cleans and corrects transcription output for improved accuracy. Given the people who may speak at the meeting, it also returns speaker hints: who each diarization speaker is, read from the transcript text alone and independent of voiceprint matching, and labels for speakers who are not on the roster (residents, employees, representatives) when the text names them
- [`summarize`](src/tasks/summarize.ts) - Generates comprehensive content summaries with subject extraction

### Media Processing
- [`downloadYTV`](src/tasks/downloadYTV.ts) - Downloads a meeting video from any source yt-dlp supports (YouTube, Facebook, Vimeo and ~1,700 more, including pages that embed a known player), a direct media file, or our Spaces storage, and extracts its audio. `POST /inspectMedia` (and `cli inspect-media <url>`) reports source metadata or a refusal without downloading the recording; [scope, limitations and verification](docs/media-sources.md)
- [`splitMediaFile`](src/tasks/splitMediaFile.ts) - Splits media files into smaller segments with precise timestamp control
- [`uploadToSpaces`](src/tasks/uploadToSpaces.ts) - Handles secure file uploads to cloud storage with public access URLs
- [`generateHighlight`](docs/generateHighlight.md) - Produces short highlight clips from source videos with optional social media transforms, speaker overlays, and captions

### Transcription & Diarization
- [`diarize`](src/tasks/diarize.ts) - Identifies and separates different speakers in audio recordings, and matches them against the voiceprints the request carries. The app sends only the voiceprints of people whose consent is in force; a request without voiceprints matches nobody
- [`splitAudioDiarization`](src/tasks/splitAudioDiarization.ts) - Splits audio files based on speaker segments with configurable duration limits
- [`transcribe`](src/tasks/transcribe.ts) - Converts audio to text with support for custom vocabulary and prompts
- [`applyDiarization`](src/tasks/applyDiarization.ts) - Applies speaker identification to existing transcripts
- [`generateVoiceprint`](src/tasks/generateVoiceprint.ts) - Creates unique speaker voice fingerprints for identification

### Diavgeia Integration
- [`pollDecisions`](src/tasks/pollDecisions.ts) - Fetches decisions from the Diavgeia (Greek Government Transparency) API and matches them to meeting agenda subjects using text similarity and LLM fallback
- [**Decision reading evaluation**](docs/decision-reading-eval.md) - the `decisions.reading` suite: scores how the reader extracts the session date, decision number and administrative body from decision PDFs
- [**Decision extraction evaluation**](docs/decision-extraction-eval.md) - the `decisions.extraction` suite: scores, per field, what the extractor reads out of a decision PDF: roll call, attendance changes, votes, agenda item and excerpt
- [**Speaker identification backtest**](docs/speaker-identification-backtest.md) - the `fix.speaker-id` suite: identifies speakers from the transcript text alone and scores, across one or more meetings, how accurately it names the people on each city's roster

### Data Synchronization
- [**PGSync**](docs/pgsync-setup.md) - Real-time change data capture that continuously syncs PostgreSQL to Elasticsearch

### Operations
- [**Scheduled jobs**](docs/scheduled-jobs.md) - The jobs that cron runs on the production host, how to change them, and what happens when one fails
- [**Logs**](docs/logs.md) - How the server, PGSync and Redis logs reach PostHog Logs, and how a log line links to its task run

The [`pipeline`](src/tasks/pipeline.ts) task orchestrates multiple tasks above in sequence, providing a complete end-to-end processing workflow.

## 🛠️ Development Setup

### Prerequisites

- Node.js ^20.11.1
- FFmpeg
- Required API keys (see [Configuration](#configuration) section)

Clone the repository:
```bash
git clone https://github.com/schemalabz/opencouncil-tasks.git
cd opencouncil-tasks
```

Copy the example environment file:
```bash
cp .env.example .env
```

Then edit the file to include your specific [configuration values](#configuration). To test changes to the LLM tasks against production runs, also see [Access and setup](docs/evals.md#access-and-setup).


### Docker Setup (Recommended)

#### Quick start (development)

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up app
```

What this gives you:
- Hot reload (bind-mounted `./src` via `Dockerfile.dev`)
- Local S3 server (SeaweedFS), with its API on `http://localhost:9000`
- Dev routes:
  - POST `/dev/test-upload` → tests the real upload pipeline
  - GET `/dev/files/:bucket/*` → serves files from the local storage (public URLs point here in dev)

Notes:
- Ensure `.env` has `PORT` and `DO_SPACES_BUCKET`; optionally set `NO_AUTH=true` for local testing.
- A plain `http://` address in `DO_SPACES_ENDPOINT` means a local storage: its files are addressed through `/dev/files`.
- Shared network with main app: if you run the main `opencouncil` app via `./run.sh`, it creates `opencouncil-net`. Otherwise, create it once: `docker network create opencouncil-net || true`. The `docker-compose.dev.yml` connects to this network.

#### Production-like run (no hot reload, no local storage)

```bash
docker compose up app
```

### Manual Setup
```bash
npm install
npm run dev
```

**Additional requirements for manual setup:**

- **yt-dlp binary** (every video download except Spaces and direct files): `ytdlp-nodejs` bundles one, which the server uses and keeps updated when `YTDLP_BIN_PATH` is unset. Set `YTDLP_BIN_PATH` to use another.

## 🔄 Callback Server

The service includes a callback server that handles asynchronous task completion notifications. This is particularly important when working with external services that need to notify our server about task completion.

For local development, you'll need to expose your local server to the internet. We recommend using [ngrok](https://ngrok.com/) for this purpose:

```bash
ngrok http 3005
```

Then, update your `.env` file with the ngrok URL:
```
PUBLIC_URL=https://your-ngrok-url.ngrok.io
```

## CLI Interface

The CLI interface provides direct access to individual tasks and starts its own server instance for handling callbacks.

### Using CLI with Docker (Recommended)

To see all available commands:

```bash
docker compose run --rm app npm run cli -- --help
```

Example - Download a YouTube video:

```bash
docker compose run --rm app npm run cli -- download-ytv "https://www.youtube.com/watch?v=VIDEO_ID"
```

**Note**: The `--` after `npm run cli` is required to pass arguments to the CLI script.

**Important**: The CLI runs pre-built code from `dist/cli.js`. After making code changes, you must rebuild.

### Using CLI Locally

If running outside Docker, you have two options:

```bash
# Use pre-built code (faster, but requires manual build after changes)
npm run cli -- --help

# Build and run (automatically compiles TypeScript first)
npm run cli:dev -- --help
```

**Tip**: Use `cli:dev` during development to ensure your changes are compiled.

## Content languages

Task requests accept standard language identifiers through `cityLanguage`. The CLI uses `--language`.
For example, `bs` selects Bosnian, `ja` selects Japanese, and `pt-BR` selects Brazilian Portuguese.
ISO aliases such as `bos` resolve to the same language as `bs`.

The task server derives a language name, ASR hint, output-language directive and transcript-correction guidance.
A new language needs no registry entry. Existing customized configurations remain in `src/lib/language.ts` as optional overrides.
Invalid explicit codes fail instead of selecting Greek. Only an omitted language keeps the legacy Greek default.
The transcription provider still determines which languages it can transcribe.

Generated headings use the requested language. Generic fallback body names and failure messages use English when no custom wording exists.
The frontend's database language choices and realm configuration remain separate from this task-server capability.

## Configuration

The service uses environment variables for configuration. Not all variables are required for all tasks - you only need to configure the ones relevant to the tasks you plan to use.

### Server Configuration
- `PORT` (default: 3000) - The port the server will listen on
- `DATA_DIR` (default: ./data) - Directory for storing data files
- `NO_AUTH` (default: false) - Disable API authentication for development
- `CORS_ORIGINS_ALLOWED` - Comma-separated list of allowed CORS origins
- `PUBLIC_URL` - Public URL for callback server (required for external service callbacks)
- `MAX_PARALLEL_TASKS` (default: 10) - Maximum number of concurrent tasks

### Authentication
- `API_TOKENS` - JSON array of valid API tokens for authentication
  - Example: `API_TOKENS=["token1","token2","token3"]`
  - Falls back to `./secrets/apiTokens.json` file if not set in environment
- `NO_AUTH` - Set to `true` to disable authentication entirely (development only)
- `PUBLIC_ENDPOINTS` - Comma-separated list of additional public endpoints

### Storage
- `DO_SPACES_KEY` - Digital Ocean Spaces access key
- `DO_SPACES_SECRET` - Digital Ocean Spaces secret key
- `DO_SPACES_ENDPOINT` - Digital Ocean Spaces endpoint
- `DO_SPACES_BUCKET` - Digital Ocean Spaces bucket name

### External Services
- `ANTHROPIC_API_KEY` - Required for summarization and content generation
- `ELEVENLABS_API_KEY` - Required for transcription (ElevenLabs Scribe v3; the key needs the `speech_to_text` permission)
- `PERPLEXITY_API_KEY` - Required for agenda processing
- `MUX_TOKEN_ID` and `MUX_TOKEN_SECRET` - Required for video processing
- `GOOGLE_API_KEY` - Required for geocoding
- `PYANNOTE_API_TOKEN` - Required for speaker diarization
- `PYANNOTE_DIARIZE_API_URL` - Pyannote API endpoint
- `MOCK_PYANNOTE` - Enable mock mode for Pyannote (development only)

### PGSync / Elasticsearch Configuration
- `PG_URL` - PostgreSQL connection URL (format: `postgres://user:password@host:port/database`)
- `ELASTICSEARCH_URL` - Elasticsearch host URL (e.g., `https://your-cluster.es.region.aws.elastic.cloud:443`)
- `ELASTICSEARCH_API_KEY_ID` - Elasticsearch API key ID (first part before `:`)
- `ELASTICSEARCH_API_KEY` - Elasticsearch API key secret (second part after `:`)
- `SCHEMA_URL` - URL to remote PGSync schema.json file (e.g., GitHub Gist raw URL)

See [PGSync Setup Guide](docs/pgsync-setup.md) for detailed configuration.

### Task-Specific Configuration
- `SCRIBE_MAX_CONCURRENT_TRANSCRIPTIONS` (default: 15) - Maximum concurrent transcription requests per process; account-wide overflow returns 429s, which are retried with backoff
- `PYANNOTE_MAX_CONCURRENT_DIARIZATIONS` (default: 5) - Maximum concurrent diarization tasks; a cancelled task gives its place away while its job still runs at pyannote
- `YTDLP_AUTO_UPDATE` - Set to `false` to pin the configured/bundled yt-dlp binary (useful for reproducible checks); updates are enabled by default
- `YTDLP_PROXY` - Residential proxy for yt-dlp lookups and downloads ([pi-proxy](https://github.com/schemalabz/pi-proxy))
- `LIVESTREAM_DOWNLOAD_MAX_WAIT_MS` (default: 5400000 = 90min) - How long a download task retries while a just-ended livestream VOD is still processing
- `LIVESTREAM_DOWNLOAD_POLL_MS` (default: 180000 = 3min) - Interval between download retries and live_status samples
- `DOWNLOAD_BOT_CHECK_BACKOFF_MS` (default: 600000 = 10min) - Wait before the retry after YouTube's bot check; doubles with each further one in a row
- `LIVESTREAM_DOWNLOAD_COMPLETENESS_RATIO` (default: 0.98) - Downloaded/reported duration ratio above which a recording counts as complete
- `LIVESTREAM_DOWNLOAD_MIN_SHORTFALL_SEC` (default: 120) - Absolute shortfall tolerance; downloads at most this many seconds short are accepted
- `LOG_DIR` - Directory for log files

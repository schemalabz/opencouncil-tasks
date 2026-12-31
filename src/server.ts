import './lib/logSetup.js';

import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import { taskManager } from './lib/TaskManager.js';
import { TASKS } from './tasks/registry.js';
import { startMonitoring } from './evals/monitor/postTask.js';
import { getExpressAppWithCallbacks } from './utils.js';
import { HealthResponse } from './types.js';
import { authMiddleware, verifyBearerToken } from './lib/auth.js';
import { logObservabilityStatus } from './lib/observability.js';
import fs from 'fs';
import { spawnSync } from 'child_process';
import devRouter from './routes/dev.js';
import uploadRouter from './routes/upload.js';
import inspectMediaRouter from './routes/inspectMedia.js';
import swaggerUi from 'swagger-ui-express';
// Swagger will be imported after routes are defined

dotenv.config();


const app = getExpressAppWithCallbacks();


const corsOptions = {
    origin: process.env.CORS_ORIGINS_ALLOWED?.split(',') || "https://opencouncil.gr",
    methods: ['GET', 'POST'],
    optionsSuccessStatus: 200
};

app.use(cors(corsOptions));

// Log incoming requests
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        const status = res.statusCode;
        const line = `${status >= 400 ? '⚠' : '→'} ${req.method} ${req.path} ${status} ${duration}ms`;
        if (status >= 500) console.error(line);
        else if (status >= 400) console.warn(line);
        else console.log(line);
    });
    next();
});

// Apply authentication middleware
app.use(authMiddleware);

// Bodies are parsed after authentication, so an unauthenticated request
// cannot make the server buffer 100 MB. A transcript needs the size.
app.use(express.json({ limit: '100mb' }));

// ============================================================================
// PUBLIC ENDPOINTS (No Authentication Required)
// ============================================================================

const YTDLP_PROBE_TTL_MS = 60_000;
let ytdlpProbe: { at: number; result: unknown } | null = null;

app.get('/health', async (req: express.Request, res: express.Response<HealthResponse>) => {
    const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const services: { [key: string]: any } = {};
    const ytdlpBin = process.env.YTDLP_BIN_PATH || 'yt-dlp';
    
    // Check yt-dlp availability/version. /health is public and the probe
    // spawns a process, so the answer is kept for a minute.
    if (ytdlpProbe && Date.now() - ytdlpProbe.at < YTDLP_PROBE_TTL_MS) {
        services.ytdlp = ytdlpProbe.result;
    } else {
        try {
            const result = spawnSync(ytdlpBin, ['--version'], { encoding: 'utf8', timeout: 3000 });
            if (result.error) {
                services.ytdlp = { status: 'unhealthy' as const, error: result.error.message };
            } else if (result.status === 0) {
                services.ytdlp = { status: 'healthy' as const, version: (result.stdout || '').trim() };
            } else {
                services.ytdlp = { status: 'unhealthy' as const, error: `exit ${result.status}` };
            }
        } catch (error) {
            services.ytdlp = { status: 'unhealthy' as const, error: error instanceof Error ? error.message : 'Unknown' };
        }
        ytdlpProbe = { at: Date.now(), result: services.ytdlp };
    }

    
    // If a Bearer token was provided, report whether it's valid.
    // Omitted entirely when no token is sent (plain health check).
    const hasAuthHeader = req.headers.authorization?.startsWith('Bearer ');
    const authenticated = hasAuthHeader ? verifyBearerToken(req) : undefined;

    res.status(200).json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        // Staging runs without NODE_ENV too, so only its .env can name it.
        environment: process.env.DEPLOYMENT_ENV || (process.env.NODE_ENV === 'development' ? 'development' : 'production'),
        version: fs.existsSync('VERSION') ? fs.readFileSync('VERSION', 'utf8').trim() : packageJson.version,
        ...(process.env.GIT_COMMIT && { commit: process.env.GIT_COMMIT }),
        name: packageJson.name,
        ...(authenticated !== undefined && { authenticated }),
        services
    });
});

// ============================================================================
// TASK CONTROL ENDPOINTS (Authentication Required)
// ============================================================================

// List all running and queued tasks with their current state
app.get('/tasks', (req, res) => {
    res.json({
        // The callback URL carries the app's token for the task.
        running: taskManager.getTaskUpdates().map(({ callbackUrl, ...task }) => task),
        queued: taskManager.getQueuedTaskSummaries(),
        maxParallelTasks: taskManager.getMaxParallelTasks(),
    });
});

// Cancel a running or queued task. Child processes, requests, uploads, downloads, waits and retry pauses
// stop at once. Only an open request to create a Mux asset runs to its end, and the task then deletes
// the asset: at most 60 seconds for each of the two requests.
app.post('/tasks/:taskId/cancel', (req, res) => {
    const outcome = taskManager.cancelTask(req.params.taskId);
    if (!outcome) {
        res.status(404).json({ error: 'Task not found' });
        return;
    }
    res.json({ taskId: req.params.taskId, status: outcome });
});

// Switch a running task's LLM calls from the Batch API to streaming
app.post('/tasks/:taskId/promote', (req, res) => {
    const outcome = taskManager.promoteTask(req.params.taskId);
    if (outcome === null) {
        res.status(404).json({ error: 'Task not found' });
        return;
    }
    if (outcome === 'queued') {
        res.status(409).json({ error: 'Task is queued, not running — nothing to promote yet' });
        return;
    }
    res.json({ taskId: req.params.taskId, llmMode: 'streaming' });
});

// ============================================================================
// TASK ENDPOINTS (Authentication Required)
// ============================================================================
// All task endpoints are defined here with their metadata for automatic Swagger generation

app.post('/transcribe', taskManager.registerTask(TASKS.transcribe.task, TASKS.transcribe.metadata));
app.post('/summarize', taskManager.registerTask(TASKS.summarize.task, TASKS.summarize.metadata));
app.post('/splitMediaFile', taskManager.registerTask(TASKS.splitMediaFile.task, TASKS.splitMediaFile.metadata));
app.post('/fixTranscript', taskManager.registerTask(TASKS.fixTranscript.task, TASKS.fixTranscript.metadata));
app.post('/fixFromMinutes', taskManager.registerTask(TASKS.fixFromMinutes.task, TASKS.fixFromMinutes.metadata));
app.post('/processAgenda', taskManager.registerTask(TASKS.processAgenda.task, TASKS.processAgenda.metadata));
app.post('/generateVoiceprint', taskManager.registerTask(TASKS.generateVoiceprint.task, TASKS.generateVoiceprint.metadata));
app.post('/generateHighlight', taskManager.registerTask(TASKS.generateHighlight.task, TASKS.generateHighlight.metadata));
app.post('/pollDecisions', taskManager.registerTask(TASKS.pollDecisions.task, TASKS.pollDecisions.metadata));

// Matches the gate on the other dev routes below: NODE_ENV is unset in the
// deployed environments, so anything but an explicit === 'development' would
// register this in production too.
if (process.env.NODE_ENV === 'development') {
    app.post('/dev/slowTask', taskManager.registerTask(TASKS.devSlowTask.task, TASKS.devSlowTask.metadata));
}

// Resolve task paths from Express routes, then load API Documentation
taskManager.resolvePathsFromApp(app);
import('./lib/swaggerConfig.js').then(({ swaggerSpec }) => {
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
        explorer: true,
        customCss: '.swagger-ui .topbar { display: none }',
        customSiteTitle: 'OpenCouncil Tasks API',
        swaggerOptions: {
            persistAuthorization: true,
            displayRequestDuration: true,
            showExtensions: true,
            showCommonExtensions: true,
        }
    }));
    console.log('📚 API Documentation available at /docs');
});

// ============================================================================
// FILE UPLOAD ENDPOINT
// ============================================================================

app.use('/upload-video', uploadRouter);

// ============================================================================
// MEDIA INSPECTION ENDPOINT (synchronous)
// ============================================================================

app.use('/inspectMedia', inspectMediaRouter);

// ============================================================================
// DEVELOPMENT ROUTES
// ============================================================================

// Development routes (only in development mode)
if (process.env.NODE_ENV === 'development') {
    app.use('/dev', devRouter);
    console.log('🔧 Development routes mounted at /dev');
}
        

// ============================================================================
// SERVER SETUP
// ============================================================================

// A crash prints its stack outside the logger, with no task fields. This line names
// the tasks that the crash stops, so their records can be found by trace id.
process.on('uncaughtExceptionMonitor', (error, origin) => {
    console.error(`Crash (${origin}). Running tasks: ${taskManager.describeRunningTasks() || 'none'}.`, error);
});

// Handle graceful shutdown
process.on('SIGTERM', async () => {
    console.log('SIGTERM received. Shutting down gracefully...');

    // Stop the server from accepting new connections
    server.close(() => {
        console.log('Server closed. No longer accepting connections.');
    });

    try {
        // Wait for all running tasks to finish
        console.log('Waiting for all tasks to complete...');
        await taskManager.finish();
        console.log('All tasks completed.');
    } catch (error) {
        console.error('Error during graceful shutdown:', error);
    } finally {
        // Exit the process
        console.log('Exiting process.');
        process.exit(0);
    }
});

const port = process.env.PORT || 3000;
const server = app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
    logObservabilityStatus();
    startMonitoring();

    console.log('\nAvailable Endpoints:');
    (app as any)._router.stack.forEach((middleware: any) => {
        if (middleware.route) { // routes registered directly on the app
            const methods = Object.keys(middleware.route.methods).map(method => method.toUpperCase()).join(', ');
            console.log(`  ${methods.padEnd(8)} ${middleware.route.path}`);
        }
    });
    console.log();
});

if (process.argv.includes('--console')) {
    setInterval(() => taskManager.printTaskUpdates(), 5000);
} else {
    let lastTaskCount = 0;
    setInterval(() => {
        const taskUpdates = taskManager.getTaskUpdates();
        const tasksRunning = taskUpdates.length;
        const tasksQueued = taskManager.getQueuedTasksCount();

        // Only log if there are tasks or if the count changed
        if (tasksRunning === 0 && tasksQueued === 0 && lastTaskCount === 0) {
            return;
        }
        lastTaskCount = tasksRunning + tasksQueued;

        let longestRunningTaskDuration = 0;
        if (tasksRunning > 0) {
            const oldestTask = taskUpdates.reduce((oldest, current) =>
                oldest.createdAt < current.createdAt ? oldest : current
            );
            const durationSeconds = Math.floor((Date.now() - new Date(oldestTask.createdAt).getTime()) / 1000);
            longestRunningTaskDuration = durationSeconds;
        }

        // Pretty formatted output
        const runningEmoji = tasksRunning > 0 ? '🔄' : '✓';
        const queuedEmoji = tasksQueued > 0 ? '⏳' : '';
        const durationStr = longestRunningTaskDuration > 0
            ? ` (longest: ${longestRunningTaskDuration}s)`
            : '';

        console.log(`${runningEmoji} Tasks: ${tasksRunning} running${durationStr}${queuedEmoji ? ` ${queuedEmoji} ${tasksQueued} queued` : ''}`);
    }, 30000);
}
---
name: task-creation
description: Create a new task in the opencouncil-tasks codebase. Use when implementing new features or task handlers.
allowed-tools: Read, Write, Edit, Bash, Glob, Grep
---

# SKILL: Create New Task

You are creating a new task in the opencouncil-tasks codebase. Follow these instructions precisely.

## Task Structure

Each task is made with `defineTask(steps, run)` (`src/tasks/defineTask.ts`): an ordered list of steps, and the work that runs them. The registry accepts nothing else. The helper reports the current step to the app and records the duration of each step.

## Steps to Create a New Task

### 1. Define Types in `src/types.ts`

Add request and result types for your task:

```typescript
/*
 * Task: YourTaskName
 */

export interface YourTaskRequest extends TaskRequest {
    // Input parameters
    someInput: string;
    optionalInput?: number;
}

export interface YourTaskResult {
    // Output data
    someOutput: string;
    metadata?: {
        // Optional metadata about the operation
    };
}
```

**Rules:**
- Request types extend `TaskRequest` (which includes `callbackUrl: string`)
- Use descriptive names that match the task purpose
- Include optional `metadata` in results for debugging/logging info

### 2. Create Task File in `src/tasks/`

Create `src/tasks/yourTaskName.ts`:

```typescript
import { YourTaskRequest, YourTaskResult } from "../types.js";
import { defineTask } from "./defineTask.js";

export const yourTaskName = defineTask({
    fetch: { label: 'Fetch documents' },
    read: { label: 'Read documents', unit: 'documents' },
}, async (request: YourTaskRequest, step): Promise<YourTaskResult> => {
    const documents = await step('fetch', () => fetchDocuments(request.someInput));

    const texts = await step('read', async count => {
        const texts: string[] = [];
        for (const document of documents) {
            count(texts.length, documents.length);
            texts.push(await readDocument(document));
        }
        return texts;
    });

    return { someOutput: texts.join('\n') };
});
```

**Steps:**
- All work that can take more than a few seconds is inside a step. Time outside a step is recorded nowhere, and the page keeps showing the step before it.
- Split where the time or the cause of a failure differs: a wait, a download and a model call are three steps.
- The label says what happens, in English, in the words of the person who watches: "Read transcript", not "Phase 1".
- Give a `unit` (plural) to a step that repeats over items, and call `count(done, total)` as they finish. It throws in a cancelled task, so a call inside an event or stream handler needs a `try`.
- Order the steps as they run. When two overlap, the first in the list is shown, so work that runs beside the others goes last. Await it before the task returns.
- Two runs of the same step must not overlap: the first one to end takes the step off the page. For parallel items, open the step once and count the items inside it.
- When you change a task, check that its steps still describe it. A new label starts a new series in PostHog.

**Rules:**
- Use `.js` extensions in imports (ESM requirement)
- Export a named constant matching the filename
- Log important info at start for debugging

### 3. Register the Task (`src/tasks/registry.ts`, `src/server.ts`)

Add an entry to `TASKS`; the server and the eval task runner both read it:

```typescript
import { yourTaskName } from './yourTaskName.js';

export const TASKS = {
    // ... existing tasks
    yourTaskName: {
        task: yourTaskName,
        metadata: { summary: 'One line', description: 'What it does', version: 1 },
    },
} satisfies Record<string, RegisteredTask>;
```

Then expose its endpoint in `src/server.ts`:

```typescript
app.post('/yourTaskName', taskManager.registerTask(TASKS.yourTaskName.task, TASKS.yourTaskName.metadata));
```

### 4. Add CLI Support (`src/cli.ts`)

If the task should be callable from CLI, add a command:

```typescript
program
    .command("your-task-name")
    .description("Description of what the task does")
    .requiredOption("--input <file>", "Path to input JSON file")
    .option("--optional-param <value>", "Optional parameter description")
    .action(async (options) => {
        // Parse input, call task, output results
    });
```

### 5. Create Unit Tests

Create `src/tasks/yourTaskName.test.ts` for pure functions:

**DO test:**
- Pure helper functions (parsing, formatting, calculations)
- Any function with stable input → output behavior

**DO NOT test:**
- Network calls, file I/O, external services
- These are covered by integration/smoke tests

### 6. Document the Task

After implementation is complete, use `/task-docs` to create documentation in `docs/yourTaskName.md`.

## External Service Integration

If your task calls external APIs:

### Create a Client in `src/lib/`

```typescript
// src/lib/ServiceClient.ts
export interface ServiceResponse {
    // Response types
}

class ServiceClient {
    private baseUrl: string;
    private apiKey: string;

    constructor() {
        this.baseUrl = process.env.SERVICE_API_URL || "https://api.service.com";
        this.apiKey = process.env.SERVICE_API_KEY || "";
    }

    async fetchData(params: object): Promise<ServiceResponse> {
        // Implementation
    }
}

export const serviceClient = new ServiceClient();
```

**Rules:**
- Use environment variables for configuration
- Export a singleton instance for convenience
- Define clear interfaces for API responses

## Checklist Before Completing

- [ ] Types defined in `src/types.ts`
- [ ] Task implementation in `src/tasks/yourTaskName.ts`, with all slow work inside a step
- [ ] Task in `TASKS` (`src/tasks/registry.ts`) and its endpoint in `src/server.ts`
- [ ] CLI command added (if applicable)
- [ ] Unit tests for pure functions
- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] Documentation created (use `/task-docs`)

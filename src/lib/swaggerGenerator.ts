/**
 * Swagger Generator for Task Endpoints
 * 
 * This module generates Swagger documentation from registered task metadata
 * and Express routes, keeping Swagger logic separate from TaskManager.
 */

import { taskManager } from './TaskManager.js';

/**
 * Get the request type name for a task path
 * This follows the naming convention: TaskNameRequest
 */
function getRequestTypeName(path: string): string {
    // Remove leading slash and convert to PascalCase
    const taskName = path.substring(1);
    return taskName.charAt(0).toUpperCase() + taskName.slice(1) + 'Request';
}

/**
 * Generate Swagger paths from registered tasks
 * This keeps Swagger logic separate from TaskManager
 */
export function generateSwaggerPaths(): Record<string, any> {
    const paths: Record<string, any> = {};
    
    // Add public endpoints
    paths['/health'] = {
        get: {
            summary: 'Health check',
            description: 'Check API health and service status',
            tags: ['System'],
            responses: {
                '200': {
                    description: 'Service health information',
                    content: {
                        'application/json': {
                            schema: {
                                $ref: '#/components/schemas/HealthResponse'
                            }
                        }
                    }
                }
            }
        }
    };

    paths['/tasks'] = {
        get: {
            summary: 'Running tasks',
            description: 'List currently running and queued tasks with their status and progress',
            tags: ['System'],
            security: [{ bearerAuth: [] }],
            responses: {
                '200': {
                    description: 'Current task status',
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    running: {
                                        type: 'array',
                                        items: {
                                            type: 'object',
                                            properties: {
                                                taskId: { type: 'string', description: "The task status id from the caller's callback URL, or a generated id when the URL carries none", example: 'clx8h2k9p0001' },
                                                taskType: { type: 'string' },
                                                status: { type: 'string' },
                                                stage: { type: 'string', nullable: true },
                                                progressPercent: { type: 'number', nullable: true },
                                                createdAt: { type: 'string', format: 'date-time' },
                                                lastUpdatedAt: { type: 'string', format: 'date-time' },
                                                callbackUrl: { type: 'string' },
                                                version: { type: 'number', nullable: true },
                                                llmMode: { type: 'string', nullable: true }
                                            }
                                        }
                                    },
                                    queued: {
                                        type: 'array',
                                        items: {
                                            type: 'object',
                                            properties: {
                                                taskId: { type: 'string' },
                                                taskType: { type: 'string' },
                                                createdAt: { type: 'string', format: 'date-time' }
                                            }
                                        }
                                    },
                                    maxParallelTasks: { type: 'number' }
                                }
                            }
                        }
                    }
                },
                '401': { description: 'Unauthorized - Invalid or missing token' }
            }
        }
    };

    paths['/tasks/{taskId}/cancel'] = {
        post: {
            summary: 'Cancel a task',
            description: 'Cancel a running or queued task. These stop at once: child processes (ffmpeg, yt-dlp), LLM calls, transcription and alignment requests, the wait for a diarization or a voiceprint, and the pause before a retry. Other work, such as an HTTP download, an upload or the creation of a Mux asset, runs to its end, and the task stops at the next checkpoint. The final `cancelled` callback comes after that work: a cancel during transcription can wait for the video upload that runs in parallel.',
            tags: ['System'],
            security: [{ bearerAuth: [] }],
            parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
                '200': {
                    description: 'Task cancellation initiated',
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    taskId: { type: 'string' },
                                    status: { type: 'string', enum: ['cancelling', 'cancelled'] }
                                }
                            }
                        }
                    }
                },
                '401': { description: 'Unauthorized - Invalid or missing token' },
                '404': { description: 'Task not found' }
            }
        }
    };

    paths['/tasks/{taskId}/promote'] = {
        post: {
            summary: 'Promote task to streaming',
            description: "Switch a running task's LLM calls from the Batch API to streaming",
            tags: ['System'],
            security: [{ bearerAuth: [] }],
            parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
                '200': {
                    description: 'Task promoted to streaming',
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    taskId: { type: 'string' },
                                    llmMode: { type: 'string', enum: ['streaming'] }
                                }
                            }
                        }
                    }
                },
                '401': { description: 'Unauthorized - Invalid or missing token' },
                '404': { description: 'Task not found' },
                '409': { description: 'Task is queued, not running' }
            }
        }
    };

    // Add task endpoints
    const registeredTasks = taskManager.getAllRegisteredTasks();
    
    for (const { task, metadata } of registeredTasks) {
        if (!metadata.path) {
            console.warn(`⚠️  No path found for task: ${task.name || 'unknown'}`);
            continue;
        }

        const pathSpec: any = {
            post: {
                summary: metadata.summary,
                description: metadata.description,
                tags: metadata.tags || ['Tasks'],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: {
                                $ref: `#/components/schemas/${getRequestTypeName(metadata.path)}`
                            }
                        }
                    }
                },
                responses: {
                    '202': {
                        description: 'Task started successfully',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        message: { type: 'string', example: 'Task started' },
                                        taskId: { type: 'string', description: "Echoes the task status id from the callback URL; addresses this task in /tasks/{taskId}/cancel and /promote", example: 'clx8h2k9p0001' },
                                        queueSize: { type: 'number' },
                                        runningTasks: { type: 'number' },
                                        maxParallelTasks: { type: 'number' }
                                    }
                                }
                            }
                        }
                    },
                    '400': {
                        description: 'Invalid request'
                    },
                    '409': {
                        description: 'A task with this task status id is already running or queued'
                    },
                    '500': {
                        description: 'Task execution failed'
                    }
                }
            }
        };

        // Add security if required
        if (metadata.security) {
            pathSpec.post.security = [{ bearerAuth: [] }];
            pathSpec.post.responses['401'] = {
                description: 'Unauthorized - Invalid or missing token'
            };
        }

        paths[metadata.path] = pathSpec;
    }
    
    return paths;
}

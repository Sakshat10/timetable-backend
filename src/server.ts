// School Timetable Backend — Module 5 test run
import 'dotenv/config';
import { type FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { resolveDeploymentPosture } from './config/security.js';
import prisma from './config/database.js';
import { getDefaultRateLimitStore } from './middleware/rate-limit.distributed.js';
import { startRateLimitCleanup, type CleanupHandle } from './middleware/rate-limit.store.js';
import { setDraining } from './modules/health/readiness.js';
import { createGenerationRunnerFromEnv } from './modules/timetable-generation/timetable-generation.runner.js';
import { registerGenerationRunner } from './modules/timetable-generation/timetable-generation.runner-handle.js';
import { reportSolverStartup } from './modules/timetable-generation/timetable-generation.solver-diagnostics.js';

const PORT = parseInt(process.env.PORT || '4000', 10);
const HOST = process.env.HOST || '0.0.0.0';
/** The whole shutdown (stop accepting, stop the runner, close the pool) may take at most this long, then the process exits anyway. */
const SHUTDOWN_DEADLINE_MS = 30_000;

// The in-process generation runner (null when GENERATION_RUNNER_ENABLED=false: an API-only instance that only queues runs).
let runner: ReturnType<typeof createGenerationRunnerFromEnv> = null;
let app: FastifyInstance | undefined;
let cleanup: CleanupHandle | undefined;

async function start() {
  try {
    // Refuse to start on a missing or malformed DATABASE_URL BEFORE anything connects (the error never contains the URL)
    resolveDeploymentPosture(process.env, { requireDatabaseUrl: true });

    // Test database connection
    await prisma.$connect();
    console.log('✓ Database connected');

    // Build and start the server
    const instance = await buildApp();
    app = instance;

    // Expired shared rate-limit counters are deleted in batches (safe on every instance at once)
    cleanup = startRateLimitCleanup(getDefaultRateLimitStore(), { onError: (error) => instance.log.error({ event: 'rate_limit_cleanup_failed', err: error instanceof Error ? error.message : 'unknown error' }, 'rate-limit cleanup failed') });

    await instance.listen({ port: PORT, host: HOST });
    console.log(`✓ Server listening on http://${HOST}:${PORT}`);

    runner = createGenerationRunnerFromEnv(prisma);
    if (runner) {
      registerGenerationRunner(runner);
      runner.start();
      console.log('✓ Timetable generation runner started');
    }
    // One clear verdict in the log about the solver installation (interpreter, entrypoint, OR-Tools). Not awaited, never fatal: schools can use everything else without it.
    void reportSolverStartup({ info: (m) => console.log(m), error: (m) => console.error(m) }, runner !== null);
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Graceful shutdown. Running generations are put back in the queue (no attempt consumed) so another runner continues them.
async function stopRunner(): Promise<void> {
  if (!runner) return;
  registerGenerationRunner(null);
  try {
    await runner.stop(20);
  } catch (error) {
    console.error('Generation runner did not stop cleanly:', error instanceof Error ? error.message : 'unknown error');
  }
}

let shuttingDown = false;
async function shutdown(reason: string, exitCode: number): Promise<void> {
  if (shuttingDown) return; // a second signal while stopping changes nothing
  shuttingDown = true;
  setDraining(true); // /health/ready answers 503 from now on, so the proxy stops routing new traffic here while in-flight requests finish
  console.log(`\nShutting down gracefully (${reason})...`);
  // Never hang: whatever is stuck, the process ends after the deadline (a run left RUNNING is recovered by its expiring lease)
  const deadline = setTimeout(() => { console.error('Shutdown deadline reached: exiting now'); process.exit(exitCode || 1); }, SHUTDOWN_DEADLINE_MS);
  deadline.unref();
  try {
    cleanup?.stop();
    // 1. stop taking new connections and let requests in flight finish (a new generation request after this point cannot be queued unseen)
    if (app) await app.close().catch((error: unknown) => console.error('HTTP server did not close cleanly:', error instanceof Error ? error.message : 'unknown error'));
    // 2. stop the runner: active runs are aborted, their solver processes ended and the runs requeued
    await stopRunner();
    // 3. close the database pool
    await prisma.$disconnect();
  } catch (error) {
    console.error('Shutdown error:', error instanceof Error ? error.message : 'unknown error');
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => { void shutdown('SIGINT', 0); });
process.on('SIGTERM', () => { void shutdown('SIGTERM', 0); });
// A programming error must not leave detached solver processes behind: stop the runner (which ends them) and exit non-zero so the supervisor restarts the process.
process.on('uncaughtException', (error) => { console.error('Uncaught exception:', error instanceof Error ? error.message : 'unknown error'); void shutdown('uncaughtException', 1); });
process.on('unhandledRejection', (reason) => { console.error('Unhandled rejection:', reason instanceof Error ? reason.message : 'unknown reason'); void shutdown('unhandledRejection', 1); });

start();

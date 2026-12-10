import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { SubprocessSolverClient } from '../timetable-generation/timetable-generation.solver-client.js';

export type ComponentStatus = 'healthy' | 'degraded' | 'unavailable';
export interface ComponentHealth { status: ComponentStatus; latencyMs?: number; detail: string }
export interface PlatformHealth {
  status: ComponentStatus;
  checkedAt: string;
  components: { backend: ComponentHealth & { uptimeSeconds: number }; database: ComponentHealth; solver: ComponentHealth };
}

export const DATABASE_TIMEOUT_MS = 3_000;
export const DATABASE_SLOW_MS = 1_000;

/** Why the solver cannot be started, or null when the installation looks usable. A stat of two files: it never runs a scheduling job. */
export type SolverCheck = () => string | null;
const defaultSolverCheck: SolverCheck = () => new SubprocessSolverClient().installationProblem();

/**
 * Safe platform health checks for the owner console. Every answer is a fixed status plus a FIXED sentence: nothing from the environment, the database URL, a path, an
 * error message or a stack trace is ever copied into the response (the solver's own diagnostic names file paths, so it is deliberately reduced to a status here).
 *
 *   backend   the process answered (healthy by construction), with its uptime
 *   database  one `SELECT 1`, with a timeout: healthy; degraded when slower than DATABASE_SLOW_MS; unavailable on an error or the timeout
 *   solver    the Python interpreter and the solver entrypoint exist and are executable/readable (no job is run): healthy, or unavailable
 * Overall: unavailable when the database is, otherwise degraded when anything is not healthy, otherwise healthy. (A solver outage does not stop schools signing in or
 * editing, only generating timetables, so it degrades the platform rather than taking it down.)
 */
export class PlatformHealthService {
  constructor(
    private readonly db: Pick<PrismaClient, '$queryRaw'> = prisma,
    private readonly solverCheck: SolverCheck = defaultSolverCheck
  ) {}

  private async checkDatabase(): Promise<ComponentHealth> {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.db.$queryRaw`SELECT 1`,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), DATABASE_TIMEOUT_MS); }),
      ]);
      const latencyMs = Date.now() - started;
      return latencyMs > DATABASE_SLOW_MS
        ? { status: 'degraded', latencyMs, detail: 'The database answers slowly' }
        : { status: 'healthy', latencyMs, detail: 'The database answers' };
    } catch {
      return { status: 'unavailable', latencyMs: Date.now() - started, detail: 'The database did not answer' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private checkSolver(): ComponentHealth {
    try {
      return this.solverCheck() === null
        ? { status: 'healthy', detail: 'The solver installation is present' }
        : { status: 'unavailable', detail: 'The solver installation is not available; timetable generation will fail' };
    } catch {
      return { status: 'unavailable', detail: 'The solver installation could not be checked' };
    }
  }

  async check(): Promise<PlatformHealth> {
    const database = await this.checkDatabase();
    const solver = this.checkSolver();
    const backend = { status: 'healthy' as const, detail: 'The API process is running', uptimeSeconds: Math.floor(process.uptime()) };
    const status: ComponentStatus =
      database.status === 'unavailable' ? 'unavailable' : [database, solver, backend].every((c) => c.status === 'healthy') ? 'healthy' : 'degraded';
    return { status, checkedAt: new Date().toISOString(), components: { backend, database, solver } };
  }
}

export const platformHealthService = new PlatformHealthService();

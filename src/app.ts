import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { createSchoolCeiling, enforceSchoolCeiling } from './middleware/school-ceiling.js';
import { authMiddleware } from './middleware/auth.middleware.js';
import { globalErrorHandler } from './middleware/error-handler.js';
import { registerSwagger } from './config/swagger.js';
import { parseTrustProxy, resolveCookieSecret, resolveCorsOrigin, resolveSetupTokenTtlHours, toFastifyTrustProxy } from './config/security.js';
import { MAX_LIST_ROWS } from './utils/list-bounds.js';
import { resolveMemoryStoreSettings, resolveSchoolCeiling } from './config/rate-limit.js';
import { configureMemoryStore } from './middleware/rate-limit.middleware.js';
import { setRateLimitKeySecret } from './middleware/rate-limit.distributed.js';
import { schoolRoutes } from './modules/school/school.routes.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { academicYearRoutes } from './modules/academic-year/academic-year.routes.js';
import { gradeRoutes } from './modules/grade/grade.routes.js';
import { streamRoutes } from './modules/stream/stream.routes.js';
import { sectionRoutes } from './modules/section/section.routes.js';
import { subjectRoutes } from './modules/subject/subject.routes.js';
import { teacherRoutes } from './modules/teacher/teacher.routes.js';
import { teacherSubjectRoutes } from './modules/teacher-subject/teacher-subject.routes.js';
import { teacherSubjectGradeRoutes } from './modules/teacher-subject-grade/teacher-subject-grade.routes.js';
import { teacherSubjectStreamRoutes } from './modules/teacher-subject-stream/teacher-subject-stream.routes.js';
import { teacherWorkloadRoutes } from './modules/teacher-workload/teacher-workload.routes.js';
import { subjectRequirementRoutes } from './modules/subject-requirement/subject-requirement.routes.js';
import { sectionSubjectTeacherRoutes } from './modules/section-subject-teacher/section-subject-teacher.routes.js';
import { scheduleConfigRoutes } from './modules/schedule-config/schedule-config.routes.js';
import { timetableFeasibilityRoutes } from './modules/timetable-feasibility/timetable-feasibility.routes.js';
import { timetableGenerationRoutes } from './modules/timetable-generation/timetable-generation.routes.js';
import { timetableVersionRoutes } from './modules/timetable-version/timetable-version.routes.js';
import { substitutionRoutes } from './modules/substitution/substitution.routes.js';
import { curriculumRoutes } from './modules/curriculum/curriculum.routes.js';
import { recordDeletionRoutes } from './modules/record-deletion/record-deletion.routes.js';

export interface BuildAppOptions {
  /** The environment to configure from. Defaults to process.env (tests pass their own). */
  env?: Record<string, string | undefined>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? process.env;

  // Security configuration is validated BEFORE anything else: a bad COOKIE_SECRET or TRUST_PROXY stops the app here (never a silent fallback in production).
  const cookieSecret = resolveCookieSecret(env);
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  const corsOrigin = resolveCorsOrigin(env); // fail fast on a wildcard or malformed FRONTEND_URL
  resolveSetupTokenTtlHours(env); // fail fast on an invalid SETUP_TOKEN_TTL_HOURS
  const schoolCeiling = createSchoolCeiling(resolveSchoolCeiling(env)); // fail fast on an invalid ceiling
  configureMemoryStore(resolveMemoryStoreSettings(env)); // fail fast on an invalid in-memory rate-limit setting
  setRateLimitKeySecret(cookieSecret.secret); // the shared rate-limit counters are keyed with a hash derived from it

  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL || 'info',
    },
    // false (the default): request.ip is the socket address and X-Forwarded-For is ignored. Only the proxies named in TRUST_PROXY may set it.
    trustProxy: toFastifyTrustProxy(trustProxy),
  });
  if (cookieSecret.warning) app.log.warn(cookieSecret.warning);
  if (corsOrigin.warning) app.log.warn(corsOrigin.warning);

  // Never echo the message of a 5xx error to the client (a database outage, for example, would leak a source path and query).
  app.setErrorHandler(globalErrorHandler);

  // Register plugins
  await app.register(cors, {
    origin: corsOrigin.origin,
    credentials: true,
  });

  await app.register(cookie, {
    secret: cookieSecret.secret,
    hook: 'onRequest',
  });

  // Register Swagger documentation (the /documentation UI is served only in development and test, or with ENABLE_API_DOCS=true)
  await registerSwagger(app, env);

  // Health check endpoint
  app.get('/health', {
    schema: {
      tags: ['Health'],
      description: 'Health check endpoint to verify API availability',
      response: {
        200: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            timestamp: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  }, async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  // Basic hardening headers for a JSON API (no dependency needed): no MIME sniffing, no framing, no referrer, and API responses (private, per-session data) are never cached.
  app.addHook('onSend', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  // A list that reached the row ceiling (MAX_LIST_ROWS) may be incomplete: say so, so a client can page with limit/offset where the endpoint supports them.
  app.addHook('preSerialization', async (request, reply, payload) => {
    const data = (payload as { data?: unknown } | null)?.data;
    if (request.method === 'GET' && Array.isArray(data) && data.length >= MAX_LIST_ROWS) reply.header('X-Result-Truncated', 'true');
    return payload;
  });

  // DEFAULT-DENY authentication, BEFORE body validation: every route needs a valid session unless it is in this short public list. Without this, a route that
  // validates its body first answers 400 (and spends validation work, and reveals its schema) to callers who are not signed in, and a new route that forgets its
  // own authMiddleware would be open. The per-route authMiddleware stays (it is a no-op once the admin is attached).
  const PUBLIC_ROUTES = new Set(['GET /health', 'POST /api/admin/register', 'POST /api/admin/login', 'POST /api/admin/logout', 'POST /api/schools']);
  app.addHook('preValidation', async (request, reply) => {
    if (request.is404) return; // no such route: the 404 handler answers (nothing to protect, and docs that are switched off must stay 404)
    const { method, url } = request.routeOptions;
    if (PUBLIC_ROUTES.has(`${method === 'HEAD' ? 'GET' : method} ${url}`) || url?.startsWith('/documentation')) return;
    if ((request.routeOptions.config as { public?: boolean } | undefined)?.public === true) return; // an explicit opt-out, declared on the route itself (used by test routes)
    const answered = await authMiddleware(request, reply);
    if (answered !== undefined || reply.sent) return reply;
    // general ceiling per school (memory, per process); the expensive operations have their own shared limits
    if (enforceSchoolCeiling(schoolCeiling, request, reply)) return reply;
  });

  // Register routes
  await app.register(adminRoutes, { prefix: '/api' });
  await app.register(schoolRoutes, { prefix: '/api' });
  await app.register(academicYearRoutes, { prefix: '/api' });
  await app.register(gradeRoutes, { prefix: '/api' });
  await app.register(streamRoutes, { prefix: '/api' });
  await app.register(sectionRoutes, { prefix: '/api' });
  await app.register(subjectRoutes, { prefix: '/api' });
  await app.register(teacherRoutes, { prefix: '/api' });
  await app.register(teacherSubjectRoutes, { prefix: '/api' });
  await app.register(teacherSubjectGradeRoutes, { prefix: '/api' });
  await app.register(teacherSubjectStreamRoutes, { prefix: '/api' });
  await app.register(teacherWorkloadRoutes, { prefix: '/api' });
  await app.register(subjectRequirementRoutes, { prefix: '/api' });
  await app.register(sectionSubjectTeacherRoutes, { prefix: '/api' });
  await app.register(scheduleConfigRoutes, { prefix: '/api' });
  await app.register(timetableFeasibilityRoutes, { prefix: '/api' });
  await app.register(timetableGenerationRoutes, { prefix: '/api' });
  await app.register(timetableVersionRoutes, { prefix: '/api' });
  await app.register(substitutionRoutes, { prefix: '/api' });
  await app.register(curriculumRoutes, { prefix: '/api' });
  await app.register(recordDeletionRoutes, { prefix: '/api' });

  return app;
}

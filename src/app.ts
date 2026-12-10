import Fastify, { type FastifyInstance } from 'fastify';
import cors, { type FastifyCorsOptions } from '@fastify/cors';
import cookie from '@fastify/cookie';
import { createSchoolCeiling, enforceSchoolCeiling } from './middleware/school-ceiling.js';
import { authMiddleware } from './middleware/auth.middleware.js';
import { globalErrorHandler } from './middleware/error-handler.js';
import { registerSwagger } from './config/swagger.js';
import { describeTrustProxy, parseTrustProxy, resolveDeploymentPosture, resolveCookieSecret, resolveCorsOrigin, resolvePlatformAdminOrigin, resolvePublicSchoolRegistration, resolveSetupTokenTtlHours, toFastifyTrustProxy } from './config/security.js';
import { PLATFORM_PUBLIC_ROUTES, enforceOwnerOrigin, isPlatformRoute, ownerAuthMiddleware } from './middleware/platform-owner-auth.middleware.js';
import { platformAuthRoutes } from './modules/platform-auth/platform-auth.routes.js';
import { platformSchoolRoutes } from './modules/platform-school/platform-school.routes.js';
import { platformOperationsRoutes } from './modules/platform-operations/platform-operations.routes.js';
import { readinessService } from './modules/health/readiness.js';
import { resolveSubscriptionGraceDays, setSubscriptionGraceDays } from './modules/school-access/school-access.js';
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
  const platformAdminOrigin = resolvePlatformAdminOrigin(env); // fail fast on a wildcard or malformed PLATFORM_ADMIN_URL
  const deployment = resolveDeploymentPosture(env); // warnings only here (the real server start also requires a usable DATABASE_URL)
  const publicRegistration = resolvePublicSchoolRegistration(env); // fail fast on an invalid PUBLIC_SCHOOL_REGISTRATION
  setSubscriptionGraceDays(resolveSubscriptionGraceDays(env)); // fail fast on an invalid SUBSCRIPTION_GRACE_DAYS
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
  const proxyPosture = describeTrustProxy(trustProxy, env.NODE_ENV);
  app.log.info(proxyPosture.summary);
  if (proxyPosture.warning) app.log.warn(proxyPosture.warning);
  for (const warning of deployment.warnings) app.log.warn(warning);
  if (cookieSecret.warning) app.log.warn(cookieSecret.warning);
  if (corsOrigin.warning) app.log.warn(corsOrigin.warning);
  if (platformAdminOrigin.warning) app.log.warn(platformAdminOrigin.warning);
  if (publicRegistration.warning) app.log.warn(publicRegistration.warning);

  // Never echo the message of a 5xx error to the client (a database outage, for example, would leak a source path and query).
  app.setErrorHandler(globalErrorHandler);

  // Register plugins
  // CORS is decided per request path: the school API answers only the school frontend's origin, and /api/platform/* answers only the owner console's origin
  // (PLATFORM_ADMIN_URL; none when unset outside development/test). Neither origin can call the other's API with credentials.
  await app.register(cors, () => (request: { url: string }, callback: (error: Error | null, options: FastifyCorsOptions) => void) => {
    const platform = isPlatformRoute(request.url.split('?')[0]);
    callback(null, { origin: platform ? (platformAdminOrigin.origin === null ? false : [platformAdminOrigin.origin]) : corsOrigin.origin, credentials: true });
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

  // Readiness (see modules/health/readiness.ts): 200 when the database answers a trivial query in time, otherwise 503. Public (a load balancer cannot sign in), fixed
  // body, no detail. /health above is the LIVENESS probe and does not touch the database.
  app.get('/health/ready', {
    schema: {
      tags: ['Health'],
      description: 'Readiness: 200 when this instance can reach its database (one SELECT 1 with a short timeout), 503 when it cannot or is shutting down. Fixed body, no detail.',
      response: {
        200: { type: 'object', properties: { status: { type: 'string', example: 'ready' }, timestamp: { type: 'string', format: 'date-time' } } },
        503: { type: 'object', properties: { status: { type: 'string', example: 'unavailable' }, timestamp: { type: 'string', format: 'date-time' } } },
      },
    },
  }, async (_request, reply) => {
    const ready = await readinessService.isReady();
    reply.header('Cache-Control', 'no-store');
    return reply.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable', timestamp: new Date().toISOString() }); // returned: see the double-send note on the hooks below
  });

  // Basic hardening headers for a JSON API (no dependency needed): no MIME sniffing, no framing, no referrer, and API responses (private, per-session data) are never cached.
  app.addHook('onSend', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  // A list that reached the row ceiling (MAX_LIST_ROWS) may be incomplete: say so, so a client can page with limit/offset where the endpoint supports them.
  // CALLBACK style on purpose, NOT async: an async preSerialization hook next to the async onSend hook above delays the end of the response by extra promise
  // ticks. Every `async` handler that calls reply.send() and returns undefined (the house style) then sees reply.sent === false, and Fastify sends a SECOND time:
  // "Reply was already sent" and "Cannot write headers after they are sent" in the log for nearly every request (the client still got the first, correct
  // response). test-no-double-send.ts guards this; adding another async hook of this kind would need `return reply` in the handlers.
  app.addHook('preSerialization', (request, reply, payload, done) => {
    const data = (payload as { data?: unknown } | null)?.data;
    if (request.method === 'GET' && Array.isArray(data) && data.length >= MAX_LIST_ROWS) reply.header('X-Result-Truncated', 'true');
    done(null, payload);
  });

  // DEFAULT-DENY authentication, BEFORE body validation: every route needs a valid session unless it is in this short public list. Without this, a route that
  // validates its body first answers 400 (and spends validation work, and reveals its schema) to callers who are not signed in, and a new route that forgets its
  // own authMiddleware would be open. The per-route authMiddleware stays (it is a no-op once the admin is attached).
  const PUBLIC_ROUTES = new Set(['GET /health', 'GET /health/ready', 'POST /api/admin/register', 'POST /api/admin/login', 'POST /api/admin/logout', 'POST /api/schools']);
  app.addHook('preValidation', async (request, reply) => {
    if (request.is404) return; // no such route: the 404 handler answers (nothing to protect, and docs that are switched off must stay 404)
    const { method, url } = request.routeOptions;
    // PLATFORM OWNER routes (/api/platform/*): a separate identity. Decided from the route's own pattern, so a new route under this prefix is owner-protected by
    // default. Same-origin check for state changes first, then the owner session (the OWNER cookie only: request.admin is never set here and the school
    // guard below never runs for these routes). The single public entry is the owner login.
    if (isPlatformRoute(url)) {
      const refused = enforceOwnerOrigin(request, reply, platformAdminOrigin.origin);
      if (refused) return refused;
      if (PLATFORM_PUBLIC_ROUTES.has(`${method} ${url}`)) return;
      const answered = await ownerAuthMiddleware(request, reply);
      if (answered !== undefined || reply.sent) return reply;
      return;
    }
    if (PUBLIC_ROUTES.has(`${method === 'HEAD' ? 'GET' : method} ${url}`) || url?.startsWith('/documentation')) return;
    if ((request.routeOptions.config as { public?: boolean } | undefined)?.public === true) return; // an explicit opt-out, declared on the route itself (used by test routes)
    const answered = await authMiddleware(request, reply);
    if (answered !== undefined || reply.sent) return reply;
    // general ceiling per school (memory, per process); the expensive operations have their own shared limits
    if (enforceSchoolCeiling(schoolCeiling, request, reply)) return reply;
  });

  // Register routes
  await app.register(adminRoutes, { prefix: '/api' });
  await app.register(platformAuthRoutes, { prefix: '/api' });
  await app.register(schoolRoutes, { prefix: '/api', publicRegistration: publicRegistration.enabled });
  await app.register(platformSchoolRoutes, { prefix: '/api' });
  await app.register(platformOperationsRoutes, { prefix: '/api' });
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

import { z } from 'zod';
import { listAuditEventsQuerySchema, platformAuditQueryService } from '../platform-audit/platform-audit.query.js';
import { ANALYTICS_MONTHS_DEFAULT, ANALYTICS_MONTHS_MAX, platformAnalyticsService } from '../platform-analytics/platform-analytics.service.js';
import { platformHealthService } from '../platform-health/platform-health.service.js';
import { emptyBodySchema, schoolAdminParamSchema, schoolIdParamSchema } from '../platform-school-admin/platform-school-admin.schema.js';
import { platformSchoolAdminService } from '../platform-school-admin/platform-school-admin.service.js';
import { createSubscriptionSchema, extendSubscriptionSchema, updateSubscriptionSchema } from '../platform-subscription/platform-subscription.schema.js';
import { platformSubscriptionService } from '../platform-subscription/platform-subscription.service.js';
import { registrationInvitationService } from '../registration-invitation/registration-invitation.service.js';
import { ownerHandler } from './platform-http.js';

// Thin handlers: validate (strict Zod), call the service with the owner's id, answer in the standard envelope.

const analyticsQuerySchema = z.strictObject({
  months: z.coerce.number({ error: 'months must be an integer' }).int('months must be an integer').min(1, `months must be between 1 and ${ANALYTICS_MONTHS_MAX}`).max(ANALYTICS_MONTHS_MAX, `months must be between 1 and ${ANALYTICS_MONTHS_MAX}`).optional(),
});

export const platformOperationsController = {
  // ---- subscriptions
  getSubscription: ownerHandler(async (req) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    return { message: 'Subscription retrieved successfully', data: await platformSubscriptionService.get(id) };
  }),
  createSubscription: ownerHandler(async (req, owner) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    const input = createSubscriptionSchema.parse(req.body ?? {});
    return { status: 201, message: 'Subscription created', data: await platformSubscriptionService.create(id, input, owner.id) };
  }),
  updateSubscription: ownerHandler(async (req, owner) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    const input = updateSubscriptionSchema.parse(req.body ?? {});
    return { message: 'Subscription updated', data: await platformSubscriptionService.update(id, input, owner.id) };
  }),
  extendSubscription: ownerHandler(async (req, owner) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    const input = extendSubscriptionSchema.parse(req.body ?? {});
    return { message: 'Subscription extended', data: await platformSubscriptionService.extend(id, input, owner.id) };
  }),

  // ---- school administrators
  listAdmins: ownerHandler(async (req) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    return { message: 'Administrators retrieved successfully', data: await platformSchoolAdminService.list(id) };
  }),
  getAdmin: ownerHandler(async (req) => {
    const { id, adminId } = schoolAdminParamSchema.parse(req.params);
    return { message: 'Administrator retrieved successfully', data: await platformSchoolAdminService.get(id, adminId) };
  }),
  deactivateAdmin: ownerHandler(async (req, owner) => {
    const { id, adminId } = schoolAdminParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    return { message: 'Administrator deactivated and signed out', data: await platformSchoolAdminService.setActive(id, adminId, false, owner.id) };
  }),
  reactivateAdmin: ownerHandler(async (req, owner) => {
    const { id, adminId } = schoolAdminParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    const data = await platformSchoolAdminService.setActive(id, adminId, true, owner.id);
    return { message: data.schoolAccess.allowed ? 'Administrator reactivated' : 'Administrator reactivated, but the school is still refused (see schoolAccess.code)', data };
  }),
  resetAdminPassword: ownerHandler(async (req, owner) => {
    const { id, adminId } = schoolAdminParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    const data = await platformSchoolAdminService.resetPassword(id, adminId, owner.id);
    return { message: 'A new temporary password was issued. It is shown only once', data, noStore: true };
  }),

  // ---- registration invitations (the one-time code with which a school's first administrator registers)
  getInvitation: ownerHandler(async (req) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    return { message: 'Registration invitation retrieved successfully', data: await registrationInvitationService.getStatus(id) };
  }),
  generateInvitation: ownerHandler(async (req, owner) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    const data = await registrationInvitationService.generate(id, owner.id);
    return { status: 201, message: 'A new registration code was generated. It is shown only once', data, noStore: true };
  }),
  revokeInvitation: ownerHandler(async (req, owner) => {
    const { id } = schoolIdParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    return { message: 'The registration code was revoked. It can no longer be used', data: await registrationInvitationService.revoke(id, owner.id) };
  }),

  // ---- analytics, audit, health
  analytics: ownerHandler(async (req) => {
    const { months } = analyticsQuerySchema.parse(req.query ?? {});
    return { message: 'Analytics retrieved successfully', data: await platformAnalyticsService.overview(months ?? ANALYTICS_MONTHS_DEFAULT) };
  }),
  auditEvents: ownerHandler(async (req) => {
    const query = listAuditEventsQuerySchema.parse(req.query ?? {});
    const { items, total, limit, offset } = await platformAuditQueryService.list(query);
    return { message: 'Audit events retrieved successfully', data: items, meta: { total, limit, offset } };
  }),
  health: ownerHandler(async () => ({ message: 'Platform health', data: await platformHealthService.check(), noStore: true })),
};

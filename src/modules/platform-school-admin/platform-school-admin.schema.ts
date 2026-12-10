import { z } from 'zod';

export const schoolIdParamSchema = z.strictObject({ id: z.string().uuid('Invalid school ID format') });
export const schoolAdminParamSchema = z.strictObject({ id: z.string().uuid('Invalid school ID format'), adminId: z.string().uuid('Invalid administrator ID format') });
/** The state-changing admin routes take no body (an empty object is accepted; anything else is a 400). */
export const emptyBodySchema = z.strictObject({});

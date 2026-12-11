import { z } from 'zod';
import { SETUP_TOKEN_PATTERN } from '../school/setup-token.js';

// Password validation: minimum 8 characters, at least one uppercase, one lowercase, one number
const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(100, 'Password must not exceed 100 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number');

const nameSchema = z
  .string()
  .min(1, 'Name is required')
  .max(200, 'Name must not exceed 200 characters')
  .trim();

const emailSchema = z
  .string()
  .email('Invalid email format')
  .toLowerCase()
  .trim();

const registrationCodeSchema = z.string().trim().regex(SETUP_TOKEN_PATTERN, 'Invalid registration code format');

/**
 * First-admin registration: the school's UUID plus the school's one-time REGISTRATION CODE (issued by the platform owner when the school was created or
 * later from the owner console; also by the deprecated public school creation and the operator-run recovery command), an email and a password.
 * `registrationCode` is the field; `setupToken` is its deprecated alias (exactly one of the two). `name` is optional: an administrator who registers with
 * a code gives only an email and a password. The code's FORMAT is checked here (a malformed value is a 400); whether it is valid for this school is decided,
 * without saying why it is not, by the service (401).
 */
export const registerAdminSchema = z
  .object({
    schoolId: z.string().uuid('Invalid school ID format'),
    registrationCode: registrationCodeSchema.optional(),
    setupToken: registrationCodeSchema.optional(),
    name: nameSchema.optional(),
    email: emailSchema.pipe(z.string().max(254, 'Email is too long')),
    password: passwordSchema,
  })
  .superRefine((v, ctx) => {
    if (v.registrationCode === undefined && v.setupToken === undefined) ctx.addIssue({ code: 'custom', path: ['registrationCode'], message: 'registrationCode is required' });
    else if (v.registrationCode !== undefined && v.setupToken !== undefined) ctx.addIssue({ code: 'custom', path: ['setupToken'], message: 'Send registrationCode only (setupToken is its deprecated alias)' });
  })
  .transform(({ registrationCode, setupToken, ...rest }) => ({ ...rest, registrationCode: (registrationCode ?? setupToken)! }));

/**
 * POST /api/admins (authenticated): another admin for the CALLER'S school. The school comes from the session, never from the request, so the
 * object is strict: a schoolId (or anything else unknown) in the body is a 400, not something that is ignored or trusted.
 */
export const createAdminSchema = z.strictObject({
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
});

export const loginAdminSchema = z.object({
  schoolId: z.string().uuid('Invalid school ID format'),
  email: z
    .string()
    .max(254, 'Email is too long')
    .email('Invalid email format')
    .toLowerCase()
    .trim(),
  password: z.string().min(1, 'Password is required').max(100, 'Password is too long'),
});

/** POST /api/admin/change-password: strict (unknown fields are a 400). The new password follows the same rules as every school password and must be typed twice. */
export const changePasswordSchema = z
  .strictObject({
    currentPassword: z.string({ error: 'currentPassword is required' }).min(1, 'Current password is required').max(100, 'Current password is too long'),
    newPassword: passwordSchema,
    confirmPassword: z.string({ error: 'confirmPassword is required' }),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { message: 'Passwords do not match', path: ['confirmPassword'] });

export type RegisterAdminInput = z.input<typeof registerAdminSchema>;
export type RegisterAdminData = z.output<typeof registerAdminSchema>;
export type CreateAdminInput = z.infer<typeof createAdminSchema>;
export type LoginAdminInput = z.infer<typeof loginAdminSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

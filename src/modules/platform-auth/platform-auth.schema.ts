import { z } from 'zod';

/**
 * The owner's password rules are STRICTER than a school admin's: at least 12 characters (and at most 100, the same ceiling as every login), with an
 * uppercase letter, a lowercase letter and a digit. The owner account can create and suspend every school.
 */
export const ownerPasswordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(100, 'Password must not exceed 100 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number');

export const ownerNameSchema = z.string().trim().min(1, 'Name is required').max(200, 'Name must not exceed 200 characters');

export const ownerEmailSchema = z.string().trim().max(254, 'Email is too long').email('Invalid email format').toLowerCase();

/** POST /api/platform/auth/login. Strict: an unknown field is a 400. */
export const ownerLoginSchema = z.strictObject({
  email: ownerEmailSchema,
  password: z.string().min(1, 'Password is required').max(100, 'Password is too long'),
});

/**
 * POST /api/platform/auth/change-password. Strict. The new password follows the same owner policy as creation (12-100 characters, upper, lower, digit); the current one
 * is only checked for presence here (its correctness is decided against the stored hash, never by the schema).
 */
export const ownerChangePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1, 'Current password is required').max(100, 'Current password is too long'),
  newPassword: ownerPasswordSchema,
});

/** The operator CLI's input. */
export const createOwnerSchema = z.strictObject({
  name: ownerNameSchema,
  email: ownerEmailSchema,
  password: ownerPasswordSchema,
});

export type OwnerLoginInput = z.infer<typeof ownerLoginSchema>;
export type CreateOwnerInput = z.infer<typeof createOwnerSchema>;
export type OwnerChangePasswordInput = z.infer<typeof ownerChangePasswordSchema>;

/** The only owner fields that ever leave the server. */
export interface OwnerProfile {
  id: string;
  email: string;
  name: string;
  lastLoginAt: string | null;
}

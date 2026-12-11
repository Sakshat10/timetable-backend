import { type FastifyRequest } from 'fastify';

export interface AuthenticatedAdmin {
  id: string;
  schoolId: string;
  email: string;
  /** null when the administrator registered with an invitation code without giving a name. */
  name: string | null;
  /** True while the admin still has a temporary password: the session may only use the password-change flow (enforced in authMiddleware). */
  mustChangePassword: boolean;
}

/** The authenticated platform owner: a separate identity from AuthenticatedAdmin, set ONLY on /api/platform/* requests (never request.admin). */
export interface AuthenticatedOwner {
  id: string;
  email: string;
  name: string;
  /** True while the owner still has a TEMPORARY password (set by the operator recovery CLI): the session may only change it (enforced in ownerAuthMiddleware). */
  mustChangePassword: boolean;
}

// Augment Fastify request type to include admin (a school administrator) and owner (the platform owner)
declare module 'fastify' {
  interface FastifyRequest {
    admin?: AuthenticatedAdmin;
    owner?: AuthenticatedOwner;
  }
}

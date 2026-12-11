import 'dotenv/config';
import { ownerEmailSchema } from '../modules/platform-auth/platform-auth.schema.js';
import { type OperatorFailure, type OperatorOwnerRow, type OperatorResult, type PlatformOwnerOperatorService } from '../modules/platform-auth/platform-owner-operator.service.js';

// ---------------------------------------------------------------------------
// OPERATOR COMMAND: manage platform owners. There is NO HTTP endpoint for any of this (an owner session, a stolen one included, can never lock the other owners out,
// mint credentials for them or recover accounts): whoever runs it has shell access to the deployment and its database, the same trust that created the first owner.
//
//   npm run owner:manage -- list
//   npm run owner:manage -- deactivate      --email <owner email> --confirm <the same email>
//   npm run owner:manage -- reactivate      --email <owner email> --confirm <the same email>
//   npm run owner:manage -- revoke-sessions --email <owner email> --confirm <the same email>
//   npm run owner:manage -- recover         --email <owner email> --confirm <the same email>
//   (production build:   node dist/cli/manage-platform-owners.js <command> ...)
//
//   list             every owner: email, name, active or not, temporary password pending, last login, live session count. Nothing secret exists to show.
//   deactivate       the owner can no longer sign in and every session of it is revoked (refused on its next request). REFUSED for the last active owner.
//   reactivate       the owner can sign in again (with its existing password), on a fresh session.
//   revoke-sessions  every live session of the owner is revoked; the account and password are unchanged.
//   recover          the owner forgot the password, or it may have leaked: a cryptographically random TEMPORARY password is generated, only its hash is stored, every session
//                    is revoked and the account is flagged so that the temporary password can do nothing but change itself (403 PASSWORD_CHANGE_REQUIRED elsewhere).
//                    The temporary password is shown ONCE, ONLY on an interactive terminal (stdin and stdout must both be a terminal; the command REFUSES, before changing
//                    anything, when output is piped or redirected), and is never written to a file, a log, the audit trail or the database. Hand it to the owner over a
//                    secure channel; it is useless after their first password change. Refuses an inactive owner (reactivate it first: a deliberate, separate step).
//
// DELIBERATE ACTION: every command that changes something needs --confirm with the SAME email as --email, so a mistyped or pasted command cannot hit the wrong
// account. The password is never accepted as an argument or an environment variable. Nothing printed contains a password hash, a session token, the database URL
// or database error text (it can name the server). It runs against whatever DATABASE_URL the process has: CHECK it points at the right database first.
//
// SELF-LOCKOUT: the last active owner cannot be deactivated. If the only owner is ever locked out some other way (direct database edit), run `reactivate`
// (or `recover` for a lost password) from this CLI: it needs only the database, never an owner session. See docs/owner-security-operations.md.
//
// Exit codes: 0 done, 2 usage error (including a recovery attempted without a terminal), 3 refused (unknown owner, no change needed, last active owner, inactive owner),
// 1 unexpected failure.
// ---------------------------------------------------------------------------

const COMMANDS = ['list', 'deactivate', 'reactivate', 'revoke-sessions', 'recover'] as const;
export type ManageCommand = (typeof COMMANDS)[number];
const USAGE =
  'Usage: npm run owner:manage -- list\n' +
  '       npm run owner:manage -- <deactivate|reactivate|revoke-sessions|recover> --email <owner email> --confirm <the same email>';

export type ParsedManageArgs = { command: 'list' } | { command: Exclude<ManageCommand, 'list'>; email: string };

/** Parse and validate the arguments. Returns a message string when they are unusable (never echoing more than a short fragment of the offending argument). */
export function parseManageArgs(argv: string[]): ParsedManageArgs | string {
  const [command, ...rest] = argv;
  if (command === undefined) return 'A command is required';
  if (!(COMMANDS as readonly string[]).includes(command)) return `Unknown command "${command.slice(0, 40)}"`;
  if (command === 'list') return rest.length === 0 ? { command: 'list' } : 'list takes no arguments';

  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag === undefined || !['--email', '--confirm'].includes(flag)) return `Unknown or misplaced argument${flag ? ` "${flag.slice(0, 40)}"` : ''}`;
    if (value === undefined || value.startsWith('--')) return `${flag} needs a value`;
    if (values.has(flag)) return `${flag} was given twice`;
    values.set(flag, value);
  }
  const email = values.get('--email');
  const confirm = values.get('--confirm');
  if (!email) return '--email is required';
  if (!confirm) return '--confirm is required (repeat the owner email to confirm which account this is)';
  const parsedEmail = ownerEmailSchema.safeParse(email);
  const parsedConfirm = ownerEmailSchema.safeParse(confirm);
  if (!parsedEmail.success) return '--email must be an email address';
  if (!parsedConfirm.success || parsedConfirm.data !== parsedEmail.data) return '--confirm does not match --email. Nothing was changed';
  return { command: command as Exclude<ManageCommand, 'list'>, email: parsedEmail.data };
}

export interface ManageIo {
  /** Where the temporary password may be shown. */
  stdout: { write(text: string): unknown; isTTY?: boolean };
  stderr: { write(text: string): unknown };
  stdinIsTTY: boolean;
}

const REFUSALS: Record<OperatorFailure, string> = {
  NOT_FOUND: 'No platform owner has that email. Nothing was changed.',
  NO_CHANGE: 'Nothing to do: the owner is already in that state. Nothing was changed.',
  LAST_ACTIVE_OWNER: 'Refused: that is the only active owner, and deactivating it would lock the platform out. Create or reactivate another owner first. Nothing was changed.',
  INACTIVE: 'Refused: that owner is deactivated. Reactivate it first (owner:manage reactivate), then recover. Nothing was changed.',
};

const fmtDate = (d: Date | null): string => (d ? d.toISOString() : 'never');
const formatRow = (o: OperatorOwnerRow): string =>
  `${o.email}  |  ${o.name}  |  ${o.isActive ? 'active' : 'DEACTIVATED'}${o.mustChangePassword ? '  |  temporary password pending' : ''}  |  last login ${fmtDate(o.lastLoginAt)}  |  live sessions ${o.liveSessions}`;

/** Run one command against a service. Pure with respect to process state (the terminal is injected), so it is testable. Returns the exit code. */
export async function runManage(args: ParsedManageArgs, io: ManageIo, service: Pick<PlatformOwnerOperatorService, 'list' | 'deactivate' | 'reactivate' | 'revokeSessions' | 'recover'>): Promise<number> {
  if (args.command === 'list') {
    const owners = await service.list();
    io.stderr.write(owners.length === 0 ? 'There are no platform owners. Create one with: npm run owner:create\n' : `${owners.map(formatRow).join('\n')}\n`);
    return 0;
  }

  const refuse = (result: { ok: false; reason: OperatorFailure }): number => {
    io.stderr.write(`${REFUSALS[result.reason]}\n`);
    return 3;
  };

  switch (args.command) {
    case 'deactivate': {
      const r = await service.deactivate(args.email);
      if (!r.ok) return refuse(r);
      io.stderr.write(`Deactivated the owner (id ${r.ownerId}); ${r.devicesSignedOut} session(s) revoked. It is refused from its next request.\n`);
      return 0;
    }
    case 'reactivate': {
      const r = await service.reactivate(args.email);
      if (!r.ok) return refuse(r);
      io.stderr.write(`Reactivated the owner (id ${r.ownerId}). It must sign in afresh (its sessions were revoked when it was deactivated).\n`);
      return 0;
    }
    case 'revoke-sessions': {
      const r = await service.revokeSessions(args.email);
      if (!r.ok) return refuse(r);
      io.stderr.write(`Revoked ${r.devicesSignedOut} live session(s) of the owner (id ${r.ownerId}). The account and its password are unchanged.\n`);
      return 0;
    }
    case 'recover': {
      // The temporary password is shown only on a terminal. Refuse BEFORE changing anything when it could not be shown safely: a password that was generated and
      // lost (or captured by a pipe or a log) would still have replaced the owner's real one.
      if (io.stdout.isTTY !== true || !io.stdinIsTTY) {
        io.stderr.write('Refused: recover must be run from an interactive terminal (standard input and output must be a terminal), because the temporary password is shown once on it and never stored. Nothing was changed.\n');
        return 2;
      }
      const r: OperatorResult<{ ownerId: string; temporaryPassword: string; devicesSignedOut: number }> = await service.recover(args.email);
      if (!r.ok) return refuse(r);
      io.stderr.write(
        `Recovered the owner (id ${r.ownerId}); ${r.devicesSignedOut} session(s) revoked. The temporary password follows, ONCE (it is not stored and cannot be shown again).\n` +
          'Give it to the owner over a secure channel. It can only be used to sign in and choose a new password; every other owner route answers 403 PASSWORD_CHANGE_REQUIRED until they do.\n'
      );
      io.stdout.write(`${r.temporaryPassword}\n`);
      return 0;
    }
  }
}

async function main(): Promise<number> {
  const args = parseManageArgs(process.argv.slice(2));
  if (typeof args === 'string') {
    console.error(`${args}\n${USAGE}`);
    return 2;
  }
  // a recovery that cannot show its result must fail BEFORE a database is even opened
  if (args.command === 'recover' && (process.stdout.isTTY !== true || process.stdin.isTTY !== true)) {
    console.error('Refused: recover must be run from an interactive terminal (standard input and output must be a terminal), because the temporary password is shown once on it and never stored. Nothing was changed.');
    return 2;
  }
  // imported only now: a usage error must not need a database
  const { default: prisma } = await import('../config/database.js');
  const { PlatformOwnerOperatorService } = await import('../modules/platform-auth/platform-owner-operator.service.js');
  try {
    return await runManage(args, { stdout: process.stdout, stderr: process.stderr, stdinIsTTY: process.stdin.isTTY === true }, new PlatformOwnerOperatorService(prisma));
  } catch (error) {
    // never echo database error text: it can contain the server address
    const e = error as { name?: string; code?: string };
    console.error(`Unexpected failure (${e.name ?? 'Error'}${e.code ? `, ${e.code}` : ''}). Check the database connection and try again; verify with "list" whether the change was applied.`);
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// run only when executed, not when a test imports parseManageArgs / runManage
if (process.argv[1] && /manage-platform-owners\.(ts|js)$/.test(process.argv[1])) main().then((code) => process.exit(code), () => process.exit(1));

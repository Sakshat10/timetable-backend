import 'dotenv/config';
import { createInterface } from 'node:readline';
import { type Readable, type Writable } from 'node:stream';
import { ZodError } from 'zod';
import { createOwnerSchema } from '../modules/platform-auth/platform-auth.schema.js';

// ---------------------------------------------------------------------------
// OPERATOR COMMAND: create a platform owner (the operator of the whole SaaS). There is NO HTTP endpoint that does this.
//
//   npm run owner:create
//   (production build:   node dist/cli/create-platform-owner.js)
//
// It PROMPTS for the name, the email and the password (twice). The password is read with the terminal's echo turned off, so it is never shown, never
// appears in the shell history, a process listing or the environment, and is never accepted as a command-line argument or an environment variable.
// For automation, with NO terminal attached, the three values may be piped on standard input, one per line (name, email, password): the password
// still never reaches a command line.
//
// The email is normalized to lowercase and must be new. The password must have at least 12 characters, an uppercase letter, a lowercase letter and a
// digit. It is hashed with the application's PBKDF2 (the same as school admins). Nothing printed ever contains the password, its hash, the database URL
// or other credentials, and database error text is not echoed (it can name the server). It runs against whatever DATABASE_URL the process has:
// CHECK it points at the right database before running it.
//
// Exit codes: 0 created, 2 invalid input or aborted, 3 refused (the email is already an owner), 1 unexpected failure.
// ---------------------------------------------------------------------------

export interface PromptIo {
  input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  output: Writable;
}

/** Read the three answers. On a terminal: prompts, the password hidden and confirmed. Piped: three lines. Returns a message string on failure. */
export async function readOwnerAnswers(io: PromptIo): Promise<{ name: string; email: string; password: string } | string> {
  const interactive = io.input.isTTY === true;
  const rl = createInterface({ input: io.input, output: io.output, terminal: interactive });
  const lines: string[] = [];
  let closed = false;
  const waiting: Array<(line: string | null) => void> = [];
  rl.on('line', (line) => { const next = waiting.shift(); if (next) next(line); else lines.push(line); });
  rl.on('close', () => { closed = true; for (const next of waiting.splice(0)) next(null); });
  const nextLine = (): Promise<string | null> => (lines.length > 0 ? Promise.resolve(lines.shift()!) : closed ? Promise.resolve(null) : new Promise((resolve) => { waiting.push(resolve); }));

  /** The echo of the typed characters is suppressed for hidden prompts by muting the readline output. */
  let muted = false;
  const rlAny = rl as unknown as { _writeToOutput?: (text: string) => void };
  if (interactive) {
    const original = rlAny._writeToOutput?.bind(rl);
    rlAny._writeToOutput = (text: string): void => { if (!muted) original?.(text); else if (/\r|\n/.test(text)) io.output.write('\n'); };
  }
  const ask = async (label: string, hidden: boolean): Promise<string | null> => {
    if (interactive) io.output.write(label);
    muted = interactive && hidden;
    const answer = await nextLine();
    muted = false;
    return answer;
  };

  try {
    const name = await ask('Owner name: ', false);
    const email = await ask('Owner email: ', false);
    const password = await ask('Password (input hidden): ', true);
    if (name === null || email === null || password === null) return 'Input ended before name, email and password were given';
    if (interactive) {
      const again = await ask('Repeat the password: ', true);
      if (again !== password) return 'The two passwords do not match';
    }
    return { name, email, password };
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  if (process.argv.length > 2) {
    console.error('This command takes no arguments (the password must never be on a command line).\nUsage: npm run owner:create');
    return 2;
  }
  const answers = await readOwnerAnswers({ input: process.stdin, output: process.stderr });
  if (typeof answers === 'string') {
    console.error(`Aborted: ${answers}`);
    return 2;
  }
  const parsed = createOwnerSchema.safeParse(answers);
  if (!parsed.success) {
    console.error('Invalid input:');
    for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    return 2;
  }

  // imported only now: invalid input must not need a database
  const { default: prisma } = await import('../config/database.js');
  const { PlatformOwnerService } = await import('../modules/platform-auth/platform-owner.service.js');
  try {
    const result = await new PlatformOwnerService(prisma).createOwner(parsed.data);
    if (!result.ok) {
      console.error('Refused: a platform owner with that email already exists. Nothing was changed.');
      return 3;
    }
    console.error(`Created platform owner ${result.owner.email} (id ${result.owner.id}). Sign in at POST /api/platform/auth/login.`);
    return 0;
  } catch (error) {
    if (error instanceof ZodError) {
      console.error('Invalid input.');
      return 2;
    }
    // never echo database error text: it can contain the server address
    const e = error as { name?: string; code?: string };
    console.error(`Unexpected failure (${e.name ?? 'Error'}${e.code ? `, ${e.code}` : ''}). No owner was created. Check the database connection and try again.`);
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// run only when executed, not when a test imports readOwnerAnswers
if (process.argv[1] && /create-platform-owner\.(ts|js)$/.test(process.argv[1])) main().then((code) => process.exit(code), () => process.exit(1));

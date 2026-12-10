import { randomInt } from 'node:crypto';

// A temporary password the platform owner hands to a school's first administrator. Generated with Node's CSPRNG (crypto.randomInt: unbiased), never derived from
// anything, never stored in readable form. Characters that are easy to misread when copied (0 O 1 l I) are left out, and there are no symbols, so it survives being
// pasted into a chat message or read aloud. It always satisfies the school password rules (8-100 characters, an uppercase letter, a lowercase letter, a digit).
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // 24
const LOWER = 'abcdefghijkmnpqrstuvwxyz'; // 24
const DIGIT = '23456789'; // 8
const ALPHABET = UPPER + LOWER + DIGIT; // 56 symbols
export const TEMP_PASSWORD_LENGTH = 24;
/** Bits of randomness: 24 characters from 56 symbols = 24 x log2(56) = 139 bits (the class requirement is met by rejection, which does not change the distribution). */
export const TEMP_PASSWORD_ENTROPY_BITS = Math.floor(TEMP_PASSWORD_LENGTH * Math.log2(ALPHABET.length));

export function generateTemporaryPassword(): string {
  for (;;) {
    let password = '';
    for (let i = 0; i < TEMP_PASSWORD_LENGTH; i++) password += ALPHABET[randomInt(ALPHABET.length)]!;
    if (/[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password)) return password;
  }
}

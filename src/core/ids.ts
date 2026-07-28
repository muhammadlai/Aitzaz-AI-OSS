/**
 * Identifier helpers. All identifiers are URL-safe, sortable where useful, and
 * generated from the runtime CSPRNG (`crypto.getRandomValues`), which is
 * available in both Workers and Node >= 20.
 */

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford base32, no ambiguous chars

function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

/** Random token of `length` characters from the Crockford alphabet. */
export function randomId(length = 16): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHABET[(bytes[i] as number) % ALPHABET.length];
  }
  return out;
}

/**
 * Lexicographically sortable identifier: 10 chars of base32 timestamp
 * (millisecond precision) followed by 12 chars of randomness.
 */
export function sortableId(prefix: string, now: number = Date.now()): string {
  let ts = '';
  let value = now;
  for (let i = 0; i < 10; i++) {
    ts = (ALPHABET[value % 32] as string) + ts;
    value = Math.floor(value / 32);
  }
  return `${prefix}_${ts}${randomId(12)}`;
}

export const newProcessId = (now?: number): string => sortableId('proc', now);
export const newTaskId = (now?: number): string => sortableId('task', now);
export const newRequestId = (now?: number): string => sortableId('req', now);
export const newEventId = (now?: number): string => sortableId('evt', now);
export const newMemoryId = (now?: number): string => sortableId('mem', now);
export const newPipelineId = (now?: number): string => sortableId('pipe', now);
export const newAgentId = (now?: number): string => sortableId('agent', now);
export const newMessageId = (now?: number): string => sortableId('msg', now);

/** Constant-time string comparison, used for secret material. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

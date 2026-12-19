import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const digest = (value: string) => createHash("sha256").update(value).digest();
export const same = (a: string, b: string) =>
  timingSafeEqual(digest(a), digest(b));

export type Session = {
  id: string;
  actor: string;
  csrfToken: string;
  expiresAt: number;
};

/**
 * One-use pairing codes and browser sessions, held in memory only: a service
 * restart signs every browser out and nothing secret reaches the database.
 */
export function createAuth(
  options: {
    now?: () => number;
    actor?: string;
    codeMs?: number;
    sessionMs?: number;
    attempts?: number;
  } = {},
) {
  const {
    now = Date.now,
    actor = "you",
    codeMs = 5 * 60_000,
    sessionMs = 12 * 60 * 60_000,
    attempts = 5,
  } = options;
  let pending: { code: string; expiresAt: number; left: number } | null = null;
  const sessions = new Map<string, Session>();
  const revoked = new Set<(id: string) => void>();

  function find(id: string | undefined): Session | null {
    const session = id ? sessions.get(id) : undefined;
    if (!session) return null;
    if (session.expiresAt > now()) return session;
    sessions.delete(session.id);
    return null;
  }

  return {
    /** Replaces any earlier code. Show it only on the Mac running the service. */
    issueCode() {
      const code = Array.from(
        { length: 8 },
        () => alphabet[randomInt(alphabet.length)],
      ).join("");
      pending = { code, expiresAt: now() + codeMs, left: attempts };
      return code.slice(0, 4) + "-" + code.slice(4);
    },
    /** Null when the code is wrong, used, expired or guessed too often. */
    claim(input: string): Session | null {
      if (!pending || pending.expiresAt <= now()) return null;
      if (!same(input.toUpperCase().replace(/[^0-9A-Z]/g, ""), pending.code)) {
        if (--pending.left <= 0) pending = null;
        return null;
      }
      pending = null;
      const session = {
        id: randomBytes(32).toString("base64url"),
        actor,
        csrfToken: randomBytes(32).toString("base64url"),
        expiresAt: now() + sessionMs,
      };
      sessions.set(session.id, session);
      return session;
    },
    find,
    revoke(id: string) {
      sessions.delete(id);
      for (const listener of [...revoked]) listener(id);
    },
    onRevoke(listener: (id: string) => void) {
      revoked.add(listener);
      return () => void revoked.delete(listener);
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;

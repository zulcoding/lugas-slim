/**
 * In-memory demo store and cryptographic helpers for the Lugas reference app.
 *
 * DEMO ONLY: All users, sessions, and notes live in process memory and reset
 * on restart. Replace with a persistent database and production auth provider
 * before deploying outside local experimentation.
 */
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;
const TOKEN_BYTES = 32;
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Precomputed dummy hash so failed logins for unknown emails still perform
// comparable scrypt work instead of returning instantaneously.
const DUMMY_SALT = randomBytes(SALT_BYTES).toString("hex");
const DUMMY_HASH = scryptSync("lugas-dummy-password", DUMMY_SALT, SCRYPT_KEY_LENGTH);

export type PublicUser = {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly createdAt: string;
};

type StoredUser = PublicUser & {
  readonly passwordSalt: string;
  readonly passwordHashHex: string;
};

type StoredSession = {
  readonly token: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly expiresAtMs: number;
};

export type Note = {
  readonly id: string;
  readonly userId: string;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ListNotesFilter = {
  readonly search?: string | undefined;
  readonly archived?: boolean | undefined;
  readonly limit: number;
  readonly offset: number;
};

export type ListNotesResult = {
  readonly notes: readonly Note[];
  readonly total: number;
};

export type CreateNoteInput = {
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
};

export type UpdateNoteInput = {
  readonly title?: string | undefined;
  readonly content?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly archived?: boolean | undefined;
};

export type AuthSuccess = {
  readonly ok: true;
  readonly user: PublicUser;
  readonly token: string;
};

export type RegisterOutcome = AuthSuccess | { readonly ok: false; readonly reason: "EMAIL_TAKEN" };
export type LoginOutcome = AuthSuccess | { readonly ok: false; readonly reason: "INVALID_CREDENTIALS" };

export type ReferenceStoreOptions = {
  readonly sessionTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
};

export function hashPassword(password: string, saltHex = randomBytes(SALT_BYTES).toString("hex")): {
  readonly saltHex: string;
  readonly hashHex: string;
} {
  const derived = scryptSync(password, saltHex, SCRYPT_KEY_LENGTH);
  return { saltHex, hashHex: derived.toString("hex") };
}

export function verifyPassword(password: string, saltHex: string, expectedHashHex: string): boolean {
  const expected = Buffer.from(expectedHashHex, "hex");
  const actual = scryptSync(password, saltHex, expected.length);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function toPublicUser(user: StoredUser): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
  };
}

function cloneNote(note: Note): Note {
  return {
    ...note,
    tags: [...note.tags],
  };
}

export type ReferenceStore = ReturnType<typeof createReferenceStore>;

export function createReferenceStore(options: ReferenceStoreOptions = {}) {
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const now = options.now ?? (() => Date.now());

  const usersById = new Map<string, StoredUser>();
  const userIdByEmail = new Map<string, string>();
  const sessionsByToken = new Map<string, StoredSession>();
  const notesById = new Map<string, Note>();

  function issueSession(userId: string): string {
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    const nowMs = now();
    sessionsByToken.set(token, {
      token,
      userId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + sessionTtlMs,
    });
    return token;
  }

  return {
    register(input: { readonly email: string; readonly name: string; readonly password: string }): RegisterOutcome {
      const normalizedEmail = input.email.trim().toLowerCase();
      if (userIdByEmail.has(normalizedEmail)) {
        return { ok: false, reason: "EMAIL_TAKEN" };
      }

      const { saltHex, hashHex } = hashPassword(input.password);
      const user: StoredUser = {
        id: `usr_${randomUUID()}`,
        email: normalizedEmail,
        name: input.name.trim(),
        createdAt: new Date(now()).toISOString(),
        passwordSalt: saltHex,
        passwordHashHex: hashHex,
      };

      usersById.set(user.id, user);
      userIdByEmail.set(normalizedEmail, user.id);

      const token = issueSession(user.id);
      return { ok: true, user: toPublicUser(user), token };
    },

    login(input: { readonly email: string; readonly password: string }): LoginOutcome {
      const normalizedEmail = input.email.trim().toLowerCase();
      const userId = userIdByEmail.get(normalizedEmail);
      const user = userId !== undefined ? usersById.get(userId) : undefined;

      if (user === undefined) {
        // Constant-ish work on unknown email to avoid trivial timing oracle.
        const dummy = scryptSync(input.password, DUMMY_SALT, SCRYPT_KEY_LENGTH);
        timingSafeEqual(dummy, DUMMY_HASH);
        return { ok: false, reason: "INVALID_CREDENTIALS" };
      }

      if (!verifyPassword(input.password, user.passwordSalt, user.passwordHashHex)) {
        return { ok: false, reason: "INVALID_CREDENTIALS" };
      }

      const token = issueSession(user.id);
      return { ok: true, user: toPublicUser(user), token };
    },

    authenticate(token: string): PublicUser | null {
      const session = sessionsByToken.get(token);
      if (session === undefined) return null;
      if (now() >= session.expiresAtMs) {
        sessionsByToken.delete(token);
        return null;
      }
      const user = usersById.get(session.userId);
      if (user === undefined) return null;
      return toPublicUser(user);
    },

    revokeToken(token: string): boolean {
      return sessionsByToken.delete(token);
    },

    listNotes(userId: string, filter: ListNotesFilter): ListNotesResult {
      const query = filter.search?.trim().toLowerCase();
      const owned: Note[] = [];

      for (const note of notesById.values()) {
        if (note.userId !== userId) continue;
        if (filter.archived !== undefined && note.archived !== filter.archived) continue;
        if (query !== undefined && query.length > 0) {
          const matchesText =
            note.title.toLowerCase().includes(query) ||
            note.content.toLowerCase().includes(query) ||
            note.tags.some((tag) => tag.toLowerCase().includes(query));
          if (!matchesText) continue;
        }
        owned.push(note);
      }

      // Most recently updated first, deterministic tiebreak on id.
      owned.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const slice = owned.slice(filter.offset, filter.offset + filter.limit).map(cloneNote);
      return { notes: slice, total: owned.length };
    },

    createNote(userId: string, input: CreateNoteInput): Note {
      const timestamp = new Date(now()).toISOString();
      const note: Note = {
        id: `note_${randomUUID()}`,
        userId,
        title: input.title.trim(),
        content: input.content,
        tags: [...input.tags],
        archived: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      notesById.set(note.id, note);
      return cloneNote(note);
    },

    getNote(userId: string, noteId: string): Note | null {
      const note = notesById.get(noteId);
      if (note === undefined || note.userId !== userId) return null;
      return cloneNote(note);
    },

    updateNote(userId: string, noteId: string, patch: UpdateNoteInput): Note | null {
      const existing = notesById.get(noteId);
      if (existing === undefined || existing.userId !== userId) return null;

      const updated: Note = {
        ...existing,
        title: patch.title !== undefined ? patch.title.trim() : existing.title,
        content: patch.content !== undefined ? patch.content : existing.content,
        tags: patch.tags !== undefined ? [...patch.tags] : existing.tags,
        archived: patch.archived !== undefined ? patch.archived : existing.archived,
        updatedAt: new Date(now()).toISOString(),
      };
      notesById.set(noteId, updated);
      return cloneNote(updated);
    },

    deleteNote(userId: string, noteId: string): boolean {
      const existing = notesById.get(noteId);
      if (existing === undefined || existing.userId !== userId) return false;
      return notesById.delete(noteId);
    },
  };
}

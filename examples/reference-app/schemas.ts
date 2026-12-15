/**
 * Request validation schemas (Standard Schema v1 via Zod) for the reference app.
 *
 * Every untrusted boundary — headers, path params, query params, and JSON
 * bodies — is validated declaratively so both runtime execution and the
 * generated OpenAPI 3.1 document stay aligned with one source of truth.
 */
import { z } from "zod";

const noteTagSchema = z
  .string()
  .trim()
  .min(1, "Tag must not be empty")
  .max(32, "Tag must be at most 32 characters");

const booleanQuerySchema = z.enum(["true", "false"]).transform((value) => value === "true");

/**
 * Declaring `authorization` as optional at the header-validation stage allows
 * the `requireAuth` guard to return 401 Unauthorized (instead of 422) when the
 * header is missing, while keeping `headers.authorization` typed on the client.
 */
export const authHeadersSchema = z.object({
  authorization: z.string().optional(),
});

export const registerBodySchema = z.object({
  email: z.string().trim().email("Must be a valid email address").max(254),
  name: z.string().trim().min(1, "Name is required").max(80),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password must be at most 128 characters"),
});

export const loginBodySchema = z.object({
  email: z.string().trim().email("Must be a valid email address").max(254),
  password: z.string().min(1, "Password is required").max(128),
});

export const noteIdParamsSchema = z.object({
  id: z
    .string()
    .regex(/^note_[0-9a-f-]{36}$/i, "Note id must match note_<uuid>"),
});

export const listNotesQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  archived: booleanQuerySchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createNoteBodySchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120),
  content: z.string().max(10_000).default(""),
  tags: z.array(noteTagSchema).max(10).default([]),
});

export const updateNoteBodySchema = z
  .object({
    title: z.string().trim().min(1, "Title must not be empty").max(120).optional(),
    content: z.string().max(10_000).optional(),
    tags: z.array(noteTagSchema).max(10).optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.content !== undefined ||
      value.tags !== undefined ||
      value.archived !== undefined,
    { message: "At least one field (title, content, tags, or archived) must be provided" },
  );

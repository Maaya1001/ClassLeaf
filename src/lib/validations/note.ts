import { z } from 'zod';

export const MAX_NOTE_TITLE_LENGTH = 150;
export const MAX_NOTE_CONTENT_LENGTH = 100_000;

const noteId = z.string().uuid('This note couldn’t be found.');

const title = z
  .string()
  .trim()
  .min(1, 'Note title is required')
  .max(MAX_NOTE_TITLE_LENGTH, 'Note title is too long');

const content = z
  .string()
  .max(MAX_NOTE_CONTENT_LENGTH, 'This note is too long to save. Split it into two notes.');

export const noteIdSchema = z.object({ noteId });

export const saveNoteSchema = z.object({ noteId, title, content });

export const publishNoteSchema = z.object({
  noteId,
  title,
  content,
  /** Owner explicitly confirmed publishing with unresolved flags. */
  confirmUnresolved: z.boolean().default(false),
});

export type SaveNoteInput = z.infer<typeof saveNoteSchema>;
export type PublishNoteInput = z.infer<typeof publishNoteSchema>;

/** First validation message, for the error line under the action bar. */
export function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Please check the note and try again.';
}

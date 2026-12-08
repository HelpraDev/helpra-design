import { z } from 'zod';

const timedKey = /^comment-v1:([0-9]{13}):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const maxSubmissionClockLeadMs = 15 * 60_000;
export const commentSubmissionIdSchema = z.union([z.string().regex(timedKey), z.uuid()])
  .describe('New clients use comment-v1:<Unix time in milliseconds>:<UUIDv4>. For a replacement after a rejection, honor error.details.nextSubmissionTime as the minimum timestamp. On submission_clock_ahead, use error.details.serverTime as the clock source and replace an uncertain key only if details.retired is true. Clock retirement applies within 15 minutes of server time. Legacy UUIDs can replay existing receipts.');

export function commentSubmissionId(uuid: string, now = Date.now()): string {
  return `comment-v1:${now}:${uuid}`;
}

export function commentSubmissionTime(id: string): number | null {
  const time = timedKey.exec(id)?.[1];
  return time === undefined ? null : Number(time);
}

const timestampSchema = z.number().int().min(1_000_000_000_000).max(9_999_999_999_999);
export const submissionRetryDetailsSchema = z.object({ nextSubmissionTime: timestampSchema });
export const submissionRejectionReasonSchema = z.literal('snapshot_unavailable');
const submissionRejectionDetailsSchema = submissionRetryDetailsSchema.partial().extend({
  reason: submissionRejectionReasonSchema.optional(),
});
export const submissionClockAhead = 'submission_clock_ahead';
export const submissionClockDetailsSchema = submissionRetryDetailsSchema.partial().extend({
  serverTime: timestampSchema,
  retired: z.literal(true).optional().describe('No comment was saved and this submission ID can no longer create one.'),
});

export function submissionClockDetails(details: unknown) {
  const parsed = submissionClockDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : undefined;
}

export function submissionRetryDetails(details: unknown) {
  const parsed = submissionRetryDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : undefined;
}

export function submissionRejectionDetails(details: unknown) {
  const parsed = submissionRejectionDetailsSchema.safeParse(details);
  if (parsed.success && (parsed.data.reason || parsed.data.nextSubmissionTime !== undefined)) return parsed.data;
}

export const submissionNotSaved = 'submission_not_saved';
export const drawingRecaptureRequired = 'drawing_recapture_required';
export type RejectedSubmissionCode = typeof submissionNotSaved | typeof drawingRecaptureRequired;
export type SubmissionRejection = { code: RejectedSubmissionCode; reason?: z.infer<typeof submissionRejectionReasonSchema> };

export function isRejectedSubmission(code: string): code is RejectedSubmissionCode {
  return code === submissionNotSaved || code === drawingRecaptureRequired;
}

export const rejectedSubmissionMessage: Record<RejectedSubmissionCode, string> = {
  [submissionNotSaved]: 'The comment was not saved. Refresh the preview and submit the draft again.',
  [drawingRecaptureRequired]: 'Capture every drawing layer again and submit with drawingLayerRenders and a new submissionId.',
};

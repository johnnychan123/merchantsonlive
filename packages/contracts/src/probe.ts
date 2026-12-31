import { z } from "zod";

export const PROBE_ENDPOINT = "/api/dev/probe" as const;
export const PROBE_TIMEOUT_MS = 10_000 as const;
export const INVALID_CHECK_ID_CODE = "INVALID_CHECK_ID" as const;

export const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const checkIdSchema = z.string().regex(UUID_V4_PATTERN);

export const probeStatusSchema = z.enum(["available", "unavailable"]);

export const probeResultSchema = z
  .object({
    checkId: checkIdSchema,
    status: probeStatusSchema,
  })
  .strict();

export const probeErrorSchema = z
  .object({
    code: z.literal(INVALID_CHECK_ID_CODE),
  })
  .strict();

export const probeAttemptStateSchema = z.enum([
  "idle",
  "pending",
  "available",
  "unavailable",
  "offline",
  "invalid",
  "timeout",
]);

export const probeFailureReasonSchema = z.enum([
  "API_UNAVAILABLE",
  "HTTP_400",
  "HTTP_502",
  "HTTP_ERROR",
  "NETWORK_ERROR",
  "INVALID_JSON",
  "INVALID_SCHEMA",
  "CHECK_ID_MISMATCH",
  "TIMEOUT",
]);

export type CheckId = z.infer<typeof checkIdSchema>;
export type ProbeStatus = z.infer<typeof probeStatusSchema>;
export type ProbeResult = z.infer<typeof probeResultSchema>;
export type ProbeError = z.infer<typeof probeErrorSchema>;
export type ProbeAttemptState = z.infer<typeof probeAttemptStateSchema>;
export type ProbeFailureReason = z.infer<typeof probeFailureReasonSchema>;

export interface ProbeAttempt {
  checkId: CheckId | null;
  startedAt: number | null;
  deadline: number | null;
  status?: ProbeStatus;
  state: ProbeAttemptState;
  reason?: ProbeFailureReason;
}

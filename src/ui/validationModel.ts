import { z } from "zod";
import { diagnosticSchema } from "../contracts/common.js";

export const validationReportSchema = z.object({
  id: z.string(),
  contentRevision: z.string(),
  passed: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.enum(["passed", "failed", "incomplete", "not-applicable"]),
      diagnostics: z.array(diagnosticSchema),
    }),
  ),
  usageCoverage: z.object({
    found: z.array(z.string()),
    updated: z.array(z.string()),
    visualChecked: z.array(z.string()),
    unknown: z.array(z.string()),
  }),
  captureIds: z.array(z.string()),
});

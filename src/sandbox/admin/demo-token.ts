import { z } from "zod";
import { personalTokenSchema } from "../../contracts/external-credentials.js";

export const demoTokenSchema = personalTokenSchema.extend({ displayPrefix: z.string().regex(/^hd_demo_[0-9a-f]{8}$/) });
export const issuedDemoTokenSchema = z.strictObject({
  token: demoTokenSchema,
  secret: z.string().startsWith("hd_demo_"),
});

import { z } from "zod";
import {
  operationSchemas,
  type OperationName,
} from "../contracts/operations.js";
import { publicationMetadataSchema } from "../contracts/publication.schemas.js";
import { validateOrigin } from "../contracts/origins.js";
import type { ServiceIdentity } from "../contracts/service.types.js";

export const identitySchema: z.ZodType<ServiceIdentity> = z
  .object({
    actor: z.enum(["human", "agent"]),
    mode: z.enum(["local", "server", "remote"]),
    authMode: z.enum(["trusted_local", "electron_embed", "remote_session"]).default("remote_session"),
    previewOrigin: z.string().url(),
    embedParentOrigin: z.string().url().optional(),
    localDirectoryPicker: z.boolean().optional(),
    projectsDirectory: z.string().optional(),
    operations: z.array(
      z.custom<OperationName>(
        (name) =>
          typeof name === "string" && Object.hasOwn(operationSchemas, name),
      ),
    ),
    publication: z.array(publicationMetadataSchema).optional(),
  })
  .superRefine((identity, context) => {
    try {
      validateOrigin(identity.previewOrigin, identity.mode, identity.mode === 'remote');
      return;
    } catch {
      // A malformed advertised origin must fail identity validation.
    }
    context.addIssue({ code: "custom", message: "Invalid preview origin" });
  });

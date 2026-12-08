import { z } from "zod";
import { publicationMetadataSchema } from "../contracts/publication.schemas.js";
import { supportedOperation } from "../contracts/external-editor-events.js";
import { validateOrigin } from "../contracts/origins.js";
import { legacyServiceModes, type ServiceIdentity } from "../contracts/service.types.js";
import { publicSandbox } from "./publicSandbox.js";

export const identitySchema: z.ZodType<ServiceIdentity> = publicSandbox ? z.never() : z
  .object({
    actor: z.enum(["human", "agent"]),
    mode: z.enum([...legacyServiceModes, "external"]),
    authMode: z.enum(["trusted_local", "electron_embed", "remote_session", "external_session"]).default("remote_session"),
    previewOrigin: z.string().url(),
    embedParentOrigin: z.string().url().optional(),
    localDirectoryPicker: z.boolean().optional(),
    projectsDirectory: z.string().optional(),
    operations: z.array(supportedOperation),
    publication: z.array(publicationMetadataSchema).optional(),
  })
  .superRefine((identity, context) => {
    if ((identity.mode === "external") !== (identity.authMode === "external_session")) {
      context.addIssue({ code: "custom", message: "Authentication mode does not match the service" });
    }
    try {
      validateOrigin(identity.previewOrigin, identity.mode, identity.mode === 'remote');
      return;
    } catch {
      // A malformed advertised origin must fail identity validation.
    }
    context.addIssue({ code: "custom", message: "Invalid preview origin" });
  });

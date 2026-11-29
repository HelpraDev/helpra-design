import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { projectsSchema } from '../publication/schemas.js';
import { CATALOG_DIRECTORY } from '../publication/store.constants.js';
import { validateOrigins } from '../contracts/origins.js';
import type { ServerConfiguration } from './server-config.types.js';
import { readExportConfiguration } from './export-config.js';

const environmentSchema = z.object({
 DESIGN_STATE_DIR: z.string().min(1), DESIGN_STORE_ROOT: z.string().min(1), DESIGN_BIND_HOST: z.enum(['0.0.0.0', '127.0.0.1']),
 DESIGN_CONTROL_PORT: z.coerce.number().int().min(1).max(65535), DESIGN_PREVIEW_PORT: z.coerce.number().int().min(1).max(65535),
 DESIGN_CONTROL_ORIGIN: z.string(), DESIGN_PREVIEW_ORIGIN: z.string(),
 DESIGN_HUMAN_TOKEN_FILE: z.string().min(1), DESIGN_MCP_TOKEN_FILE: z.string().min(1),
 DESIGN_PUBLISH_TOKEN_FILE: z.string().min(1).optional(), DESIGN_PUBLISH_REQUESTS_DIR: z.string().min(1).optional(), DESIGN_PUBLISH_RESULTS_DIR: z.string().min(1).optional(),
 DESIGN_PUBLISH_IDENTITY_DIR: z.string().min(1).optional(), DESIGN_PUBLISH_RESERVATIONS_DIR: z.string().min(1).optional(), DESIGN_STATUS_ORIGIN: z.string().min(1).optional(),
 DESIGN_PROJECTS_FILE: z.string().min(1), DESIGN_PUBLICATION_FILE: z.string().min(1),
});
async function secret(filename: string): Promise<string> {
 const token = (await readFile(filename, 'utf8')).replace(/\n$/, '');
 if (!/^[A-Za-z0-9_-]{43,}$/.test(token)) throw new DesignError('invalid_input', 'Server credentials must encode at least 32 random bytes as base64url');
 return token;
}
export async function readServerConfiguration(environment: NodeJS.ProcessEnv) {
 const env = environmentSchema.parse(environment);
 validateOrigins({ controlOrigin: env.DESIGN_CONTROL_ORIGIN, previewOrigin: env.DESIGN_PREVIEW_ORIGIN }, 'server');
 if (env.DESIGN_CONTROL_PORT === env.DESIGN_PREVIEW_PORT) throw new DesignError('invalid_input', 'Server listener ports must differ');
 const storeRoot = await realpath(env.DESIGN_STORE_ROOT);
 const projects = projectsSchema.parse(JSON.parse(await readFile(env.DESIGN_PROJECTS_FILE, 'utf8')) as unknown).projects;
 for (const project of projects) { if (!path.isAbsolute(project.rootPath)) throw new DesignError('invalid_input', 'Server roots must be absolute'); project.rootPath = await realpath(project.rootPath); if (project.rootPath !== path.join(storeRoot, CATALOG_DIRECTORY, project.catalogId)) throw new DesignError('invalid_input', 'Catalog roots must be the fixed common-store catalog children'); }
 if (projects.some((a, i) => projects.some((b, j) => i !== j && (a.rootPath === b.rootPath || a.rootPath.startsWith(`${b.rootPath}${path.sep}`))))) throw new DesignError('invalid_input', 'Catalog roots must be distinct and separate');
 const token = await secret(env.DESIGN_HUMAN_TOKEN_FILE), agentToken = await secret(env.DESIGN_MCP_TOKEN_FILE);
 if (token === agentToken) throw new DesignError('invalid_input', 'Server credentials must differ');
 const publishValues = [env.DESIGN_PUBLISH_TOKEN_FILE, env.DESIGN_PUBLISH_REQUESTS_DIR, env.DESIGN_PUBLISH_RESULTS_DIR, env.DESIGN_PUBLISH_IDENTITY_DIR, env.DESIGN_PUBLISH_RESERVATIONS_DIR, env.DESIGN_STATUS_ORIGIN];
 if (publishValues.some(Boolean) && !publishValues.every(Boolean)) throw new DesignError('invalid_input', 'Publication requires a distinct credential, IPC and status gateway');
 const publisherToken = env.DESIGN_PUBLISH_TOKEN_FILE ? await secret(env.DESIGN_PUBLISH_TOKEN_FILE) : undefined;
 if (publisherToken === token || publisherToken === agentToken) throw new DesignError('invalid_input', 'Publisher credential must differ');
 const publish = env.DESIGN_PUBLISH_REQUESTS_DIR && env.DESIGN_PUBLISH_RESULTS_DIR && env.DESIGN_PUBLISH_IDENTITY_DIR && env.DESIGN_PUBLISH_RESERVATIONS_DIR && env.DESIGN_STATUS_ORIGIN
  ? { requestDirectory: env.DESIGN_PUBLISH_REQUESTS_DIR, resultDirectory: env.DESIGN_PUBLISH_RESULTS_DIR, identityDirectory: env.DESIGN_PUBLISH_IDENTITY_DIR, reservationDirectory: env.DESIGN_PUBLISH_RESERVATIONS_DIR, statusOrigin: env.DESIGN_STATUS_ORIGIN } : undefined;
 const sourceExport = readExportConfiguration(environment);
 const server: ServerConfiguration = { storeRoot, bindHost: env.DESIGN_BIND_HOST, controlOrigin: env.DESIGN_CONTROL_ORIGIN, previewOrigin: env.DESIGN_PREVIEW_ORIGIN, publicationFile: env.DESIGN_PUBLICATION_FILE, projects, ...(publish ? { publish } : {}), ...(sourceExport ? { sourceExport } : {}) };
 return { stateDir: env.DESIGN_STATE_DIR, controlPort: env.DESIGN_CONTROL_PORT, previewPort: env.DESIGN_PREVIEW_PORT, token, agentToken, ...(publisherToken ? { publisherToken } : {}), server };
}

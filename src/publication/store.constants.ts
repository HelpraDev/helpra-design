export const NATIVE_CATALOGS = {
 business: { projectId: 'project-example-business' },
 works: { projectId: 'project-example-workspace' },
} as const;
export const CATALOG_DIRECTORY = 'design-catalog';
export const STORE_GUIDE_PATH = `${CATALOG_DIRECTORY}/skills/helpra-design`;
export const STORE_DURABLE_PATHS = ['.git', `${CATALOG_DIRECTORY}/business/.system`, `${CATALOG_DIRECTORY}/business/exports`, `${CATALOG_DIRECTORY}/works/.system`, `${CATALOG_DIRECTORY}/works/exports`] as const;
export const STORE_METADATA_PATHS = ['.gitignore', '.gitlab-ci.yml', 'design-system/.gitignore', 'design-system/.gitlab-ci.yml', `${CATALOG_DIRECTORY}/.gitignore`, `${CATALOG_DIRECTORY}/.gitlab-ci.yml`, `${CATALOG_DIRECTORY}/business/.gitignore`, `${CATALOG_DIRECTORY}/works/.gitignore`] as const;

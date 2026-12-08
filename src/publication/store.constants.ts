export const NATIVE_CATALOGS = {
 business: { projectId: 'project-example-business' },
 works: { projectId: 'project-example-workspace' },
} as const;
export const CATALOG_DIRECTORY = 'design-catalog';
export const STORE_GUIDE_PATH = `${CATALOG_DIRECTORY}/skills/helpra-design`;
const catalogRoots = Object.keys(NATIVE_CATALOGS).map(id => `${CATALOG_DIRECTORY}/${id}`);
export const STORE_DURABLE_PATHS = ['.git', ...catalogRoots.flatMap(root => [`${root}/.system`, `${root}/exports`])] as const;
export const STORE_METADATA_PATHS = ['.gitignore', '.gitlab-ci.yml', 'design-system/.gitignore', 'design-system/.gitlab-ci.yml',
 `${CATALOG_DIRECTORY}/.gitignore`, `${CATALOG_DIRECTORY}/.gitlab-ci.yml`, ...catalogRoots.map(root => `${root}/.gitignore`)] as const;

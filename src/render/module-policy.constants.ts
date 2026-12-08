import lucidePackage from 'lucide-react/package.json' with { type: 'json' };

export const CONTROLLED_MODULES: ReadonlySet<string> = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'scheduler', 'lucide-react']);
export const RENDERER_VERSION = 'helpra-web/0.5.7';
export const CONTROLLED_DEPENDENCIES = { 'lucide-react': lucidePackage.version } as const;

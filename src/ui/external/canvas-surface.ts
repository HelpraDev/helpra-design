import { createContext, useContext } from 'react';

export const CanvasSurfaceContext = createContext<{ visible: boolean; portal: HTMLElement | null; loadingStartedAt?: number }>({ visible: true, portal: null });

export function useCanvasSurface() { return useContext(CanvasSurfaceContext); }

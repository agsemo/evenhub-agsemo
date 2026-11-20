import { normalizeApiBase } from './config.ts';

declare const __API_BASE__: string;

/** API base fixed at build time, see vite.config.ts. */
export const API_BASE: string = normalizeApiBase(typeof __API_BASE__ === 'string' ? __API_BASE__ : undefined);

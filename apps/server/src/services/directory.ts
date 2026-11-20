import type { DirectoryDeps, PrincipalDirectory } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createPrincipalDirectory(_deps: DirectoryDeps): PrincipalDirectory {
  return notImplementedService<PrincipalDirectory>('PrincipalDirectory');
}

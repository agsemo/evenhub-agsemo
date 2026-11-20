// Build-time configuration helpers. Pure, no DOM and no bridge access.

export const PLACEHOLDER_API_BASE = 'https://api.example.invalid';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Validates the API base given at build time and returns it without a trailing
 * slash. HTTPS is required, plain HTTP is accepted only for loopback and
 * private-network hosts used during local development. Credentials, query
 * strings and fragments are rejected because the value ends up in the bundle.
 */
export function normalizeApiBase(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (value === '') return PLACEHOLDER_API_BASE;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('AGSEMO_API_BASE is not a valid URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('AGSEMO_API_BASE must not contain credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('AGSEMO_API_BASE must not contain a query string or fragment');
  }
  const localHttp = url.protocol === 'http:' && (LOOPBACK_HOSTS.has(url.hostname) || isPrivateIpv4(url.hostname));
  if (url.protocol !== 'https:' && !localHttp) {
    throw new Error('AGSEMO_API_BASE must use https (http only for local development hosts)');
  }
  return value.replace(/\/+$/, '');
}

/** The origin that goes into the network permission whitelist. */
export function apiOrigin(apiBase: string): string {
  return new URL(apiBase).origin;
}

/** Joins the API base and an absolute API path such as `/v1/inbox`. */
export function apiUrl(apiBase: string, path: string): string {
  if (!path.startsWith('/')) throw new Error('API path must start with a slash');
  return `${apiBase}${path}`;
}

export interface ManifestPermission {
  name: string;
  desc: string;
  whitelist?: string[];
}

export interface Manifest {
  permissions: ManifestPermission[];
  [key: string]: unknown;
}

/** Returns a copy of the manifest whose network whitelist is exactly the API origin. */
export function stampManifest(manifest: Manifest, apiBase: string): Manifest {
  const origin = apiOrigin(apiBase);
  let stamped = false;
  const permissions = manifest.permissions.map((permission) => {
    if (permission.name !== 'network') return permission;
    stamped = true;
    return { ...permission, whitelist: [origin] };
  });
  if (!stamped) throw new Error('manifest has no network permission to stamp');
  return { ...manifest, permissions };
}

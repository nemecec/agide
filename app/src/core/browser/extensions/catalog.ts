import type { CatalogEntry } from './types';

const BITWARDEN_HOSTS = ['bitwarden.com', '*.bitwarden.com', 'bitwarden.eu', '*.bitwarden.eu', 'icons.bitwarden.net'] as const;

/**
 * The extensions Agide can import. Only a catalog id is accepted; another id is refused. Bitwarden's US and
 * EU clouds are the default servers, and its page hosts are the same.
 */
export const EXTENSION_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'nngceckbapebfimnlniiiahkandclblb',
    name: 'Bitwarden Password Manager',
    defaultAllowHosts: BITWARDEN_HOSTS,
    pageHosts: BITWARDEN_HOSTS,
  },
];

export const catalogEntry = (id: string): CatalogEntry | undefined => EXTENSION_CATALOG.find((entry) => entry.id === id);

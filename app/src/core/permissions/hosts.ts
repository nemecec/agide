/** The IPv4 address of an IPv4-mapped IPv6 address (`[::ffff:c000:201]`), which connects to that address; any other URL host as it is. */
function unmapped(hostname: string): string {
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
  return mapped === null ? hostname : mapped.slice(1).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join('.');
}

/** The URL spelling of a host, without its DNS root dot; an IPv4-mapped address as the IPv4 address, as srt reads it. */
export function canonicalHost(host: string): string {
  if (host.endsWith('..')) return host.toLowerCase();
  const name = host.toLowerCase().replace(/\.$/, '');
  try {
    return unmapped(new URL(`http://${name.includes(':') && !name.startsWith('[') ? `[${name}]` : name}`).hostname);
  } catch {
    return name;
  }
}

function hostEntry(entry: string): { host: string; port?: number } {
  const match = /^(\[[^\]]+\]|[^:]+):([1-9][0-9]{0,4})$/.exec(entry);
  return match !== null && Number(match[2]) <= 65535 ? { host: match[1]!, port: Number(match[2]) } : { host: entry };
}

export function canonicalHostEntry(entry: string): string {
  const { host, port } = hostEntry(entry);
  const name = host.startsWith('*.') ? `*.${canonicalHost(host.slice(2))}` : canonicalHost(host);
  return port === undefined ? name : `${name}:${port}`;
}

/** Forms accepted by the srt domain schema, including its deny-all form. */
export function srtHostSupported(entry: string, deny = false): boolean {
  const { host } = hostEntry(canonicalHostEntry(entry));
  if (host === '*') return deny;
  if (host === 'localhost' || /^\[[0-9a-f:]+\]$/.test(host)) return true;
  if (host.includes(':') || host.includes('/')) return false;
  const domain = host.startsWith('*.') ? host.slice(2) : host;
  return !domain.includes('*') && domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.') && (!host.startsWith('*.') || domain.split('.').every(Boolean));
}

export function srtHostNotice(entries: readonly string[], deny: boolean): string | undefined {
  const unsupported = entries.filter((entry) => !srtHostSupported(entry, deny));
  if (unsupported.length === 0) return undefined;
  return deny
    ? `srt cannot enforce these denied entries for the process: ${unsupported.join(', ')}. Browser and tool-gate denials apply; sessions can launch.`
    : `srt rejects these allowed entries: ${unsupported.join(', ')}. They prevent session launch; remove or replace them.`;
}

/** True when the host is on the list; an entry `*.example.com` covers every subdomain of example.com. */
export function hostAllowed(host: string, allowed: readonly string[], denied: readonly string[] = []): boolean {
  if (hostDenied(host, denied)) return false;
  const name = canonicalHost(host);
  return allowed.some((entry) => {
    const rule = entry.startsWith('*.') ? `*.${canonicalHost(entry.slice(2))}` : canonicalHost(entry);
    return rule.startsWith('*.') ? name.endsWith(rule.slice(1)) : name === rule;
  });
}

/** True for an `https` origin whose host is on the list. Plain `http` is never covered by the allowlist. */
export function originAllowed(origin: string, allowed: readonly string[], denied: readonly string[] = []): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !originDenied(origin, denied) && hostAllowed(url.hostname, allowed);
}

/** Denials accept host patterns and an optional port, including the runtime's deny-all entry. */
export function hostDenied(host: string, denied: readonly string[], port?: number): boolean {
  return denied.some((entry) => {
    const parsed = hostEntry(entry);
    if (parsed.port !== undefined && parsed.port !== port) return false;
    const pattern = parsed.host;
    return pattern === '*' || hostAllowed(host, [pattern]);
  });
}

export function originDenied(origin: string, denied: readonly string[]): boolean {
  try {
    const url = new URL(origin);
    return hostDenied(url.hostname, denied, Number(url.port || (url.protocol === 'https:' ? 443 : 80)));
  } catch {
    return false;
  }
}

/** The request policy for an agent tab: host denials also apply to granted origins. */
export function originPermitted(origin: string, network: { readonly allow: readonly string[]; readonly deny: readonly string[] }, granted: () => boolean): boolean {
  if (originDenied(origin, network.deny)) return false;
  return originAllowed(origin, network.allow) || granted();
}

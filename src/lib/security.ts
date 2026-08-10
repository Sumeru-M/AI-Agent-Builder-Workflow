/**
 * Security helpers shared by the Action handlers and the executor.
 */
import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Constant-time string comparison.
 *
 * Webhook tokens and the Hasura shared secret are bearer credentials; a plain
 * `===` leaks their length and prefix through timing. Lengths are compared
 * first (unavoidable), then contents in constant time.
 */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// SSRF protection for `http_request` steps
//
// An http_request step lets a user name an arbitrary URL, which from the
// server's network position includes cloud metadata endpoints (169.254.169.254),
// the Hasura admin API, and anything else reachable inside the VPC. Blocking
// only by hostname is not enough: an attacker controls DNS, so the check has to
// happen against the RESOLVED address, and again after every redirect.
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

/** True for loopback, private, link-local, CGNAT and other non-public ranges. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);

  if (version === 4) {
    const n = ipv4ToInt(ip);
    const inRange = (cidr: string, bits: number) => {
      const base = ipv4ToInt(cidr);
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) === (base & mask);
    };
    return (
      inRange("0.0.0.0", 8) ||        // "this" network
      inRange("10.0.0.0", 8) ||       // private
      inRange("127.0.0.0", 8) ||      // loopback
      inRange("169.254.0.0", 16) ||   // link-local, incl. cloud metadata
      inRange("172.16.0.0", 12) ||    // private
      inRange("192.168.0.0", 16) ||   // private
      inRange("100.64.0.0", 10) ||    // CGNAT
      inRange("192.0.0.0", 24) ||     // IETF protocol assignments
      inRange("198.18.0.0", 15) ||    // benchmarking
      inRange("224.0.0.0", 4) ||      // multicast
      inRange("240.0.0.0", 4)         // reserved
    );
  }

  if (version === 6) {
    const addr = ip.toLowerCase().replace(/^\[|\]$/g, "");
    if (addr === "::1" || addr === "::") return true;
    // Unique-local (fc00::/7) and link-local (fe80::/10).
    if (/^f[cd]/.test(addr)) return true;
    if (/^fe[89ab]/.test(addr)) return true;
    // IPv4-mapped: re-check the embedded v4 address.
    const mapped = addr.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }

  // Not an IP literal — caller resolves first, so treat as unsafe.
  return true;
}

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

/** Throws unless `rawUrl` is http(s) and resolves exclusively to public IPs. */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedUrlError(`Not a valid URL: ${rawUrl}`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedUrlError(`Blocked protocol ${url.protocol} (only http/https allowed)`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");

  // Literal IP: check directly, no DNS involved.
  if (isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new BlockedUrlError(`Blocked request to non-public address ${host}`);
    }
    return url;
  }

  // Resolve and reject if ANY answer is private — a hostname with both a public
  // and a private A record would otherwise be a bypass.
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new BlockedUrlError(`Could not resolve host ${host}`);
  }

  if (addresses.length === 0) {
    throw new BlockedUrlError(`Host ${host} resolved to no addresses`);
  }

  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new BlockedUrlError(
        `Blocked request to ${host}: resolves to non-public address ${address}`,
      );
    }
  }

  return url;
}

/**
 * fetch() with SSRF protection maintained across redirects.
 *
 * Redirects are followed manually so each hop is re-validated; `redirect:
 * "follow"` would let a public URL bounce straight to 169.254.169.254.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number } = {},
  maxRedirects = 3,
): Promise<Response> {
  const { timeoutMs = 20_000, ...rest } = init;
  let current = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicUrl(current);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(current, {
        ...rest,
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const isRedirect = response.status >= 300 && response.status < 400;
    const location = response.headers.get("location");
    if (!isRedirect || !location) return response;

    current = new URL(location, current).toString();
  }

  throw new BlockedUrlError(`Too many redirects starting from ${rawUrl}`);
}

/**
 * Who is on the other end of a request, for the rate limiter.
 *
 * The key is the SOCKET address, the one thing a client cannot choose, unless the socket belongs
 * to a proxy listed in `TRUSTED_PROXIES`. Then it is the address that proxy says it saw:
 * `X-Real-IP`, else the RIGHT-most `X-Forwarded-For` entry. In production one proxy writes them,
 * nginx (`X-Real-IP $remote_addr` replaces whatever the client sent; `$proxy_add_x_forwarded_for`
 * appends to it), in front of a NodePort whose SNAT makes every socket a 10.x node address.
 * Everything left of the last `X-Forwarded-For` entry is the client's own text: the left-most
 * entry, which most code reads, is the one a client forges.
 *
 * ⚠ Never further left than the right-most entry, even when it is itself inside
 * `TRUSTED_PROXIES`: a client on the 10.x network would have its own address skipped, and be
 * keyed on whatever it wrote before it.
 *
 * `TRUSTED_PROXIES` is a comma-separated list of CIDRs or single addresses, IPv4 or IPv6, e.g.
 * `10.0.0.0/8`. Unset or empty: no proxy is trusted, and both headers are ignored. Behind a proxy
 * that means every client shares the proxy's bucket, so production must set it (`index.ts` warns
 * when it is unset). A malformed entry is a startup error, never a silently narrower list.
 *
 * Bun hands the socket address to `Bun.serve`'s `fetch` (`server.requestIP`), not to the app:
 * `index.ts` records it here, per Request object, before routing.
 */

const sockets = new WeakMap<Request, string>()

/** Record the socket address of a request; `index.ts` does this for every request it serves. */
export function registerSocketAddress(request: Request, address: string | null | undefined): void {
  if (address) sockets.set(request, address)
}

export function socketAddressOf(request: Request): string | undefined {
  return sockets.get(request)
}

// ── Addresses ────────────────────────────────────────────────────────────────────────────────

type Parsed = { v: 4; n: bigint } | { v: 6; n: bigint }

function parseV4(text: string): bigint | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  let n = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    n = (n << 8n) | BigInt(octet)
  }
  return n
}

function parseV6(text: string): bigint | null {
  let s = text
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  if (!s.includes(':')) return null

  // An embedded IPv4 tail (`::ffff:192.0.2.1`) is two groups.
  let tail: number[] = []
  const lastColon = s.lastIndexOf(':')
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = parseV4(s.slice(lastColon + 1))
    if (v4 === null) return null
    tail = [Number(v4 >> 16n), Number(v4 & 0xffffn)]
    s = `${s.slice(0, lastColon + 1)}x`
  }

  const halves = s.split('::')
  if (halves.length > 2) return null
  const groups = (half: string) => (half === '' ? [] : half.split(':'))
  const head = groups(halves[0])
  const rest = halves.length === 2 ? groups(halves[1]) : []
  const toNumbers = (list: string[]) =>
    list.flatMap((g) => (g === 'x' ? tail : /^[0-9a-f]{1,4}$/i.test(g) ? [Number.parseInt(g, 16)] : [Number.NaN]))
  const a = toNumbers(head)
  const b = toNumbers(rest)
  if ([...a, ...b].some(Number.isNaN)) return null
  const missing = 8 - a.length - b.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const all = [...a, ...new Array(missing).fill(0), ...b]
  return all.reduce((n, g) => (n << 16n) | BigInt(g), 0n)
}

const V4_MAPPED = 0xffffn << 32n

/** An address, with IPv4-mapped IPv6 (`::ffff:a.b.c.d`, how dual-stack sockets report IPv4) as IPv4. */
function parseAddress(text: string): Parsed | null {
  const s = text.trim().replace(/^\[(.*)\]$/, '$1')
  const v4 = parseV4(s)
  if (v4 !== null) return { v: 4, n: v4 }
  const v6 = parseV6(s)
  if (v6 === null) return null
  if (v6 >> 32n === 0xffffn) return { v: 4, n: v6 & 0xffffffffn }
  return { v: 6, n: v6 }
}

function format(a: Parsed): string {
  if (a.v === 4) return [24n, 16n, 8n, 0n].map((shift) => String((a.n >> shift) & 0xffn)).join('.')
  const groups = Array.from({ length: 8 }, (_, i) => ((a.n >> BigInt((7 - i) * 16)) & 0xffffn).toString(16))
  return groups.join(':')
}

/** The canonical text of an address (IPv4-mapped IPv6 as IPv4), or `null` when it is none. */
export function normalizeAddress(text: string | null | undefined): string | null {
  if (!text) return null
  const parsed = parseAddress(text)
  return parsed ? format(parsed) : null
}

// ── Trusted proxies ──────────────────────────────────────────────────────────────────────────

interface Range {
  v: 4 | 6
  base: bigint
  mask: bigint
}

export interface TrustedProxies {
  contains(address: string): boolean
  readonly size: number
}

/** Parse `TRUSTED_PROXIES`. Throws on the first malformed entry, naming it. */
export function parseTrustedProxies(spec: string | null | undefined): TrustedProxies {
  const ranges: Range[] = []
  for (const raw of (spec ?? '').split(',')) {
    const entry = raw.trim()
    if (!entry) continue
    const [addr, bitsText, extra] = entry.split('/')
    const parsed = extra === undefined ? parseAddress(addr) : null
    const width = parsed?.v === 4 ? 32 : 128
    const bits = bitsText === undefined ? width : /^\d{1,3}$/.test(bitsText) ? Number(bitsText) : Number.NaN
    // `::ffff:10.0.0.0/104` would be an IPv4 range written as IPv6: write it as IPv4 instead.
    if (!parsed || !Number.isInteger(bits) || bits < 0 || bits > width || (addr.includes(':') && parsed.v === 4 && bitsText)) {
      throw new Error(`TRUSTED_PROXIES: "${entry}" is not an IP address or CIDR`)
    }
    const all = (1n << BigInt(width)) - 1n
    const mask = bits === 0 ? 0n : (all << BigInt(width - bits)) & all
    ranges.push({ v: parsed.v, base: parsed.n & mask, mask })
  }
  return {
    contains(address: string) {
      const a = parseAddress(address)
      return !!a && ranges.some((r) => r.v === a.v && (a.n & r.mask) === r.base)
    },
    get size() {
      return ranges.length
    },
  }
}

/** The longest key stored for a socket address that does not parse. */
const MAX_OPAQUE_KEY = 64

/**
 * The client a request comes from, as a rate-limit key: an address, or `unknown` when the
 * request arrived without one (an in-process call, as in the tests).
 */
export function clientAddress(request: Request, trusted: TrustedProxies): string {
  const socket = socketAddressOf(request)
  const peer = normalizeAddress(socket) ?? (socket ? socket.slice(0, MAX_OPAQUE_KEY) : null)
  if (!peer) return 'unknown'
  if (trusted.size === 0 || !trusted.contains(peer)) return peer

  const real = normalizeAddress(request.headers.get('x-real-ip'))
  if (real) return real
  const last = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
    .pop()
  // Neither header, or not an address in it: not what our proxy writes. The proxy's own bucket.
  return normalizeAddress(last) ?? peer
}

/**
 * The wait a 429 asks for, as text ("45 s", "12 min": the same in English and German), or '' for
 * any other answer. From its `Retry-After`; a minute when it has none.
 */
export function rateLimitedWait(err: unknown): string {
  const response = (err as { response?: { status?: number; headers?: Record<string, unknown> } } | null)?.response
  if (response?.status !== 429) return ''
  const given = Number(response.headers?.['retry-after'])
  const seconds = Number.isFinite(given) && given > 0 ? Math.ceil(given) : 60
  return seconds < 90 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`
}

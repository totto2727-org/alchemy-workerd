const requestTimeout = 10_000
const probeTimeout = 1000

export const get = async (url: string, options?: RequestInit): Promise<Response> =>
  // oxlint-disable-next-line rules/no-fetch -- Observe the real Worker HTTP listener with a per-request timeout.
  fetch(url, { signal: AbortSignal.timeout(requestTimeout), ...options })

const isRequestUnavailable = (cause: unknown): boolean =>
  cause instanceof TypeError || (cause instanceof DOMException && cause.name === 'TimeoutError')

export const probe = async (url: string): Promise<Response | undefined> => {
  try {
    return await get(url, { signal: AbortSignal.timeout(probeTimeout) })
  } catch (error) {
    if (!isRequestUnavailable(error)) {
      throw error
    }
    return undefined
  }
}

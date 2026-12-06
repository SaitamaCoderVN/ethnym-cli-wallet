import { availableParallelism } from 'node:os'
import type { Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { matchesVanity, type VanityPattern } from '@/lib/vanity-address'
import type { VanityWorkerMessage } from '@/lib/vanity-worker'

// The web wallet's vanity-search.ts with Bun workers in place of browser ones.
// Same API, so callers and tests are the same. scripts/build.ts adds
// vanity-worker.ts as an entrypoint, which a compiled binary needs to start it.

/** How a running search is going. */
export type VanityProgress = {
  /** Keys tried so far, by all threads. */
  tried: number
  /** Keys tried per second. */
  rate: number
}

export type VanitySearchOptions = {
  onProgress?: (progress: VanityProgress) => void
  signal?: AbortSignal
  /** Threads to search with. Defaults to one per CPU core but one, at most 8. */
  threads?: number
}

/**
 * The worker's script. A compiled binary embeds it as its own entrypoint, at
 * lib/vanity-worker.js under the binary's root ($bunfs on macOS and Linux,
 * ~BUN on Windows), and bundling has moved this code into the main module.
 */
function workerUrl(): URL {
  const here = import.meta.url
  const embedded = here.includes('/$bunfs/') || here.includes('/~BUN/')
  return embedded ? new URL('./lib/vanity-worker.js', here) : new URL('./vanity-worker.ts', here)
}

/** One thread per CPU core, leaving one for the UI, at most 8. */
export function defaultVanityThreads(): number {
  return Math.max(1, Math.min(8, availableParallelism() - 1))
}

/**
 * Searches for a private key whose address has the pattern, on several worker
 * threads at once, each from its own random start. Resolves with the first key
 * found. Rejects with an AbortError when `signal` aborts.
 */
export function findVanityKey(pattern: VanityPattern, options: VanitySearchOptions = {}): Promise<Hex> {
  const { onProgress, signal, threads = defaultVanityThreads() } = options

  return new Promise<Hex>((resolve, reject) => {
    const workers: Worker[] = []
    const started = performance.now()
    let tried = 0

    const finish = () => {
      for (const worker of workers) worker.terminate()
      signal?.removeEventListener('abort', abort)
    }
    function abort() {
      finish()
      reject(new DOMException('The search was stopped.', 'AbortError'))
    }

    if (signal?.aborted) {
      abort()
      return
    }
    signal?.addEventListener('abort', abort, { once: true })

    for (let i = 0; i < threads; i++) {
      const worker = new Worker(workerUrl())
      worker.addEventListener('message', (event: MessageEvent<VanityWorkerMessage>) => {
        const message = event.data
        if (message.type === 'progress') {
          tried += message.tried
          const seconds = (performance.now() - started) / 1000
          onProgress?.({ tried, rate: seconds > 0 ? tried / seconds : 0 })
          return
        }
        finish()
        // Check the thread's answer before anyone relies on it.
        if (matchesVanity(privateKeyToAccount(message.privateKey).address, pattern)) resolve(message.privateKey)
        else reject(new Error("The search returned a key that doesn't match. Please try again."))
      })
      worker.addEventListener('error', (event) => {
        finish()
        reject(new Error(event.message || 'The search stopped with an error.'))
      })
      workers.push(worker)
      worker.postMessage(pattern)
    }
  })
}

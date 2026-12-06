import {
  randomVanityStart,
  searchVanityKeys,
  vanityKeyToHex,
  type VanityPattern,
} from "@/lib/vanity-address";

// A worker thread's global scope: Bun types it as a Worker port.
declare const self: Worker;

// One vanity search thread (see vanity-search.ts): it tries keys from its own
// random start until one matches, reporting how many it tried along the way.

export type VanityWorkerMessage =
  | { type: "progress"; tried: number }
  | { type: "found"; privateKey: `0x${string}` };

const CHUNK = 4096;
const REPORT_EVERY_MS = 250;

self.addEventListener("message", (event: MessageEvent<VanityPattern>) => {
  const pattern = event.data;
  let start = randomVanityStart();
  let tried = 0;
  let reported = performance.now();

  for (;;) {
    const found = searchVanityKeys(start, CHUNK, pattern);
    if (found !== undefined) {
      self.postMessage({ type: "found", privateKey: vanityKeyToHex(found) } satisfies VanityWorkerMessage);
      return;
    }
    start += BigInt(CHUNK);
    tried += CHUNK;
    const now = performance.now();
    if (now - reported >= REPORT_EVERY_MS) {
      self.postMessage({ type: "progress", tried } satisfies VanityWorkerMessage);
      tried = 0;
      reported = now;
    }
  }
});

export class RateLimiter {
    private requestTimestamps: Map<string, number[]> = new Map();
    private requestsPerMinute: number;
    private windowMs: number;
    private cleanupInterval: number;
    private maxTrackedKeys: number;
    private requestCount: number = 0;
    private earliestFirst: number = Infinity;

    constructor(requestsPerMinute: number = 100, windowMs: number = 60000, cleanupInterval: number = 100, maxTrackedKeys: number = 10000) {
        this.requestsPerMinute = requestsPerMinute;
        this.windowMs = windowMs;
        this.cleanupInterval = cleanupInterval;
        this.maxTrackedKeys = maxTrackedKeys;
    }

    // Stored keys may include stale entries until a sweep occurs.
    public get trackedKeysCount(): number {
        return this.requestTimestamps.size;
    }

    private cleanupStaleEntries(now: number): void {
        const cutoff = now - this.windowMs;
        if (!(this.earliestFirst > cutoff)) {
            for (const [key, timestamps] of this.requestTimestamps) {
                // Timestamps are sorted ascending, so a fresh first entry
                // means the entire array is fresh.
                if (timestamps.length === 0 || timestamps[0] > cutoff) {
                    continue;
                }
                // Binary search for the first fresh timestamp (array is sorted ascending)
                let lo = 0, hi = timestamps.length;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (timestamps[mid] > cutoff) {
                        hi = mid;
                    } else {
                        lo = mid + 1;
                    }
                }
                if (lo === timestamps.length) {
                    this.requestTimestamps.delete(key);
                } else if (lo > 0 && lo * 2 >= timestamps.length) {
                    // Amortize compaction without changing Map insertion order.
                    timestamps.copyWithin(0, lo);
                    timestamps.length -= lo;
                }
            }

            this.earliestFirst = Infinity;
            for (const timestamps of this.requestTimestamps.values()) {
                this.earliestFirst = Math.min(this.earliestFirst, timestamps[0]);
            }
        }

        if (this.requestTimestamps.size > this.maxTrackedKeys) {
            const toEvict = this.requestTimestamps.size - this.maxTrackedKeys;
            type Candidate = { key: string; last: number; order: number };
            const heap: Candidate[] = [];
            // The root is the newest candidate, with later insertions losing ties.
            const later = (a: Candidate, b: Candidate): boolean =>
                a.last > b.last || (a.last === b.last && a.order > b.order);
            let insertionOrder = 0;
            for (const [key, timestamps] of this.requestTimestamps) {
                const last = timestamps[timestamps.length - 1];
                const order = insertionOrder++;
                if (heap.length < toEvict) {
                    heap.push({ key, last, order });
                    let i = heap.length - 1;
                    while (i > 0) {
                        const parent = (i - 1) >>> 1;
                        if (!later(heap[i], heap[parent])) break;
                        [heap[i], heap[parent]] = [heap[parent], heap[i]];
                        i = parent;
                    }
                } else if (last < heap[0].last) {
                    // Strict comparison retains earlier-inserted keys on ties.
                    heap[0] = { key, last, order };
                    let i = 0;
                    while (i * 2 + 1 < heap.length) {
                        let child = i * 2 + 1;
                        if (child + 1 < heap.length && later(heap[child + 1], heap[child])) {
                            child++;
                        }
                        if (!later(heap[child], heap[i])) break;
                        [heap[i], heap[child]] = [heap[child], heap[i]];
                        i = child;
                    }
                }
            }
            for (const { key } of heap) {
                this.requestTimestamps.delete(key);
            }
        }
    }

    // Index of the first timestamp still inside the window (ts > cutoff).
    // Timestamps are sorted ascending, so stale entries always form a prefix.
    private firstFreshIndex(timestamps: number[], cutoff: number): number {
        let lo = 0, hi = timestamps.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (timestamps[mid] > cutoff) {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        return lo;
    }

    // Injected times must be nondecreasing to keep timestamps ordered.
    public isAllowed(key: string, now: number = performance.now()): boolean {
        const cutoff = now - this.windowMs;

        // Periodic cleanup of stale entries across all keys
        this.requestCount++;
        if (this.requestCount >= this.cleanupInterval) {
            this.requestCount = 0;
            this.cleanupStaleEntries(now);
        }

        // Get or create timestamp list for this key
        let timestamps = this.requestTimestamps.get(key) || [];

        // Fast path: the oldest timestamp is fresh → nothing stale, O(1).
        // Otherwise binary search the first fresh timestamp — O(log n) — and
        // count the window without filtering or copying it.
        const firstFresh = timestamps.length > 0 && timestamps[0] <= cutoff
            ? this.firstFreshIndex(timestamps, cutoff)
            : 0;
        const freshCount = timestamps.length - firstFresh;

        if (freshCount === 0) {
            // All timestamps are stale — remove this key entry
            this.requestTimestamps.delete(key);
            timestamps = [];
        } else if (firstFresh > 0 && firstFresh * 2 >= timestamps.length) {
            // Drop the stale prefix only once it dominates the array, so the
            // copy stays amortized O(1) per recorded request
            timestamps = timestamps.slice(firstFresh);
        }

        // Check if we've exceeded the limit
        if (freshCount >= this.requestsPerMinute) {
            return false;
        }

        // Add current timestamp and save
        if (freshCount === 0) {
            this.earliestFirst = Math.min(this.earliestFirst, now);
        }
        timestamps.push(now);
        this.requestTimestamps.set(key, timestamps);

        return true;
    }
}
type EvictionCandidate = { key: string; last: number; order: number };

function isLaterCandidate(a: EvictionCandidate, b: EvictionCandidate): boolean {
    return a.last > b.last || (a.last === b.last && a.order > b.order);
}

function siftUpCandidate(heap: EvictionCandidate[]): void {
    let i = heap.length - 1;
    while (i > 0) {
        const parent = (i - 1) >>> 1;
        if (!isLaterCandidate(heap[i], heap[parent])) break;
        [heap[i], heap[parent]] = [heap[parent], heap[i]];
        i = parent;
    }
}

function siftDownCandidate(heap: EvictionCandidate[]): void {
    let i = 0;
    while (i * 2 + 1 < heap.length) {
        let child = i * 2 + 1;
        if (child + 1 < heap.length && isLaterCandidate(heap[child + 1], heap[child])) {
            child++;
        }
        if (!isLaterCandidate(heap[child], heap[i])) break;
        [heap[i], heap[child]] = [heap[child], heap[i]];
        i = child;
    }
}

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
            this.pruneStaleEntries(cutoff);
        }

        const overflow = this.requestTimestamps.size - this.maxTrackedKeys;
        if (overflow > 0) {
            this.evictOverflowKeys(overflow);
        }
    }

    private pruneStaleEntries(cutoff: number): void {
        let nextEarliest = Infinity;
        for (const [key, timestamps] of this.requestTimestamps) {
            if (timestamps.length === 0) {
                continue;
            }
            if (timestamps[0] <= cutoff) {
                const lo = this.firstFreshIndex(timestamps, cutoff);
                if (lo === timestamps.length) {
                    this.requestTimestamps.delete(key);
                    continue;
                }
                if (lo * 2 >= timestamps.length) {
                    timestamps.copyWithin(0, lo);
                    timestamps.length -= lo;
                }
            }
            if (timestamps[0] < nextEarliest) {
                nextEarliest = timestamps[0];
            }
        }
        this.earliestFirst = nextEarliest;
    }

    private evictOverflowKeys(toEvict: number): void {
        const evictionHeap: EvictionCandidate[] = [];
        let insertionOrder = 0;
        for (const [key, timestamps] of this.requestTimestamps) {
            const last = timestamps[timestamps.length - 1];
            const order = insertionOrder++;
            if (evictionHeap.length < toEvict) {
                evictionHeap.push({ key, last, order });
                siftUpCandidate(evictionHeap);
            } else if (last < evictionHeap[0].last) {
                evictionHeap[0] = { key, last, order };
                siftDownCandidate(evictionHeap);
            }
        }
        for (const candidate of evictionHeap) {
            this.requestTimestamps.delete(candidate.key);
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
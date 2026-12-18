import type { JsonValue } from "./payload.ts";
import { resolve, SEPARATOR } from "jsr:@std/path@^1.1.5";

export interface QueueEvent<T> {
    queue: string;
    payload: T;
    enqueue: boolean;
    dequeue: boolean;
}

export function isQueueEvent<T>(value: unknown): value is QueueEvent<T> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const event = value as Record<string, unknown>;
    return typeof event.queue === "string" &&
        "payload" in event &&
        typeof event.enqueue === "boolean" &&
        typeof event.dequeue === "boolean" &&
        event.enqueue !== event.dequeue;
}

function concatBytes(parts: Uint8Array[], totalLen: number, tail?: Uint8Array): Uint8Array {
    const out = new Uint8Array(totalLen + (tail ? tail.length : 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    if (tail && tail.length > 0) {
        out.set(tail, offset);
    }
    return out;
}

function parseLine<T>(line: string): QueueEvent<T> | undefined {
    try {
        const event = JSON.parse(line);
        if (isQueueEvent<T>(event)) {
            return event;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

export interface QueueStore<T = string> {
    saveEvent(queueName: string, payload: T, isEnqueue: boolean): void;
    replace(events: Array<QueueEvent<T>>): void;
    loadState(): Array<QueueEvent<T>>;
    dir(dir: string): void;
    close(): void;
}

export class PersistDirectoryInUseError extends Error {
    constructor(directory: string) {
        super(`PERSIST directory ${directory} is already in use by another queue process`);
        this.name = "PersistDirectoryInUseError";
    }
}

function absoluteDirectory(directory: string): string {
    const resolved = resolve(directory);
    return resolved.endsWith(SEPARATOR) ? resolved : resolved + SEPARATOR;
}

/** Persists payloads as JSON; T must be JSON-compatible. */
export class FileStore<T extends JsonValue = string> implements QueueStore<T> {
    private directory = absoluteDirectory("");
    private writeHandle: Deno.FsFile | null = null;
    private ownerHandle: Deno.FsFile | null = null;
    private encoder = new TextEncoder();

    private get path(): string {
        return this.directory + "persist.dat";
    }

    private get tempPath(): string {
        return this.path + ".tmp";
    }

    private ensureDirectory(): void {
        Deno.mkdirSync(this.directory, { recursive: true });
    }

    private serialize(event: QueueEvent<T>): Uint8Array {
        return this.encoder.encode(JSON.stringify({
            queue: event.queue,
            payload: event.payload,
            enqueue: event.enqueue,
            dequeue: event.dequeue,
        }) + "\n");
    }

    private syncDirectory(): void {
        const dir = Deno.openSync(this.directory, { read: true });
        try {
            dir.syncSync();
        } finally {
            dir.close();
        }
    }

    private closeWriteHandle(): void {
        if (this.writeHandle !== null) {
            this.writeHandle.close();
            this.writeHandle = null;
        }
    }

    private releaseOwnership(): void {
        if (this.ownerHandle !== null) {
            this.ownerHandle.close();
            this.ownerHandle = null;
        }
    }

    // Two processes serving one directory each keep their own in-memory
    // queues, so both deliver the same item and each shutdown snapshot
    // erases the other's items. Hold an exclusive lock on a separate file
    // (persist.dat is replaced by rename, so its lock would not carry over)
    // for as long as this store owns the directory. The OS drops the lock
    // when the process exits, including on SIGKILL.
    public claimDirectory(): void {
        if (this.ownerHandle !== null) {
            return;
        }
        this.ensureDirectory();
        const handle = Deno.openSync(this.directory + "persist.lock", { write: true, create: true });
        if (!handle.tryLockSync(true)) {
            handle.close();
            throw new PersistDirectoryInUseError(this.directory);
        }
        this.ownerHandle = handle;
    }

    private removeTempFile(): void {
        try {
            Deno.removeSync(this.tempPath);
        } catch (cleanupError) {
            if (!(cleanupError instanceof Deno.errors.NotFound)) {
                throw cleanupError;
            }
        }
    }

    // Lazily open the write handle so that dir() with an invalid path
    // doesn't throw until an actual I/O operation is attempted.
    private ensureOpen(): void {
        this.claimDirectory();
        if (this.writeHandle === null) {
            this.ensureDirectory();
            this.writeHandle = Deno.openSync(this.path, { write: true, create: true, append: true });
        }
    }

    public saveEvent(queueName: string, payload: T, isEnqueue: boolean): void {
        this.append({
            queue: queueName,
            payload: payload,
            enqueue: isEnqueue,
            dequeue: !isEnqueue,
        });
    }

    // writeSync() may write fewer bytes than requested (e.g. on a full
    // volume) without throwing, so keep writing until every byte is down
    // or the OS reports the error.
    private writeAll(file: Deno.FsFile, bytes: Uint8Array): void {
        let offset = 0;
        while (offset < bytes.length) {
            const written = file.writeSync(bytes.subarray(offset));
            if (written === 0) {
                throw new Error("Failed to write to " + this.path + ": wrote 0 bytes");
            }
            offset += written;
        }
    }

    // A failed append is rolled back to the previous end of the log, so a
    // partial line can never be glued onto the next appended event.
    private append(event: QueueEvent<T>): void {
        this.ensureOpen();
        const handle = this.writeHandle!;
        handle.lockSync(true);
        try {
            const end = handle.statSync().size;
            try {
                this.writeAll(handle, this.serialize(event));
            } catch (error) {
                handle.truncateSync(end);
                handle.seekSync(end, Deno.SeekMode.Start);
                throw error;
            }
        } finally {
            handle.unlockSync();
        }
    }

    public replace(events: Array<QueueEvent<T>>): void {
        this.claimDirectory();
        this.ensureDirectory();
        let renamed = false;
        let temp: Deno.FsFile | null = null;
        try {
            temp = Deno.openSync(this.tempPath, { write: true, create: true, truncate: true });
            temp.lockSync(true);
            try {
                for (const event of events) {
                    this.writeAll(temp, this.serialize(event));
                }
                temp.syncSync();
            } finally {
                temp.unlockSync();
                temp.close();
                temp = null;
            }
            Deno.renameSync(this.tempPath, this.path);
            renamed = true;
            this.closeWriteHandle();
            this.syncDirectory();
        } catch (error) {
            if (temp !== null) {
                try {
                    temp.close();
                } catch (closeError) {
                    void closeError;
                }
            }
            if (!renamed) {
                this.removeTempFile();
            }
            throw error;
        }
    }

    public loadState(): Array<QueueEvent<T>> {
        this.claimDirectory();
        try {
            const file = Deno.openSync(this.path, { read: true });
            file.lockSync(false);
            try {
                // Stream-parse line by line using byte-level 0x0A framing so
                // long records spanning many chunks are scanned in O(N) time.
                const events: QueueEvent<T>[] = [];
                const decoder = new TextDecoder();
                const chunk = new Uint8Array(4096);
                const pendingParts: Uint8Array[] = [];
                let pendingLen = 0;

                const emitLine = (bytes: Uint8Array) => {
                    if (bytes.length === 0) {
                        return;
                    }
                    const event = parseLine<T>(decoder.decode(bytes));
                    if (event) {
                        events.push(event);
                    }
                };

                while (true) {
                    const read = file.readSync(chunk);
                    if (!read) {
                        break;
                    }
                    const slice = chunk.subarray(0, read);
                    let start = 0;
                    while (start < slice.length) {
                        const nl = slice.indexOf(10, start);
                        if (nl === -1) {
                            const tail = slice.slice(start);
                            pendingParts.push(tail);
                            pendingLen += tail.length;
                            break;
                        }
                        const seg = slice.subarray(start, nl);
                        if (pendingParts.length === 0) {
                            emitLine(seg);
                        } else {
                            emitLine(concatBytes(pendingParts, pendingLen, seg));
                            pendingParts.length = 0;
                            pendingLen = 0;
                        }
                        start = nl + 1;
                    }
                }
                // Process any remaining line without a trailing newline
                if (pendingLen > 0) {
                    emitLine(concatBytes(pendingParts, pendingLen));
                }
                return events;
            } finally {
                file.unlockSync();
                file.close();
            }
        } catch (error) {
            if (error instanceof Deno.errors.NotFound) {
                return [];
            }
            throw error;
        }
    }

    public dir(dir: string): void {
        this.closeWriteHandle();
        this.releaseOwnership();
        this.directory = absoluteDirectory(dir);
    }

    public close(): void {
        this.closeWriteHandle();
        this.releaseOwnership();
    }
}

export class MemoryStore<T = string> implements QueueStore<T> {
    private events: Array<QueueEvent<T>> = [];

    public saveEvent(queueName: string, payload: T, isEnqueue: boolean): void {
        this.events.push({
            queue: queueName,
            payload,
            enqueue: isEnqueue,
            dequeue: !isEnqueue
        });
    }

    public replace(events: Array<QueueEvent<T>>): void {
        this.events = [...events];
    }

    public loadState(): Array<QueueEvent<T>> {
        return [...this.events];
    }

    public dir(): void {}

    public close(): void {}
}
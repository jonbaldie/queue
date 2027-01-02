export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

export type Payload = Exclude<JsonValue, null>;

export class InvalidPayloadError extends Error {
    constructor(message: string = "Invalid JSON") {
        super(message);
        this.name = "InvalidPayloadError";
    }
}

export class PayloadTooLargeError extends Error {
    constructor(message: string = "Payload too large") {
        super(message);
        this.name = "PayloadTooLargeError";
    }
}

export const DEFAULT_MAX_PAYLOAD_SIZE = 1024 * 1024; // 1 MB

export class JsonNestingTooDeepError extends Error {
    constructor(message: string = "Invalid JSON") {
        super(message);
        this.name = "JsonNestingTooDeepError";
    }
}

export class UnsupportedNumberError extends Error {
    constructor(message: string = "Payload contains an unsupported number") {
        super(message);
        this.name = "UnsupportedNumberError";
    }
}

export const MAX_JSON_DEPTH = 3000;

function canonicalJsonNumber(source: string): string {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
    if (match === null) {
        return source;
    }

    const sign = match[1] === "-" ? "-" : "";
    const digits = `${match[2]}${match[3] ?? ""}`.replace(/^0+/, "");
    if (digits === "") {
        return "0";
    }

    let exponent = Number(match[4] ?? "0") - (match[3]?.length ?? 0);
    let end = digits.length;
    while (digits[end - 1] === "0") {
        end--;
    }
    exponent += digits.length - end;
    return `${sign}${digits.slice(0, end)}e${exponent}`;
}

function isUnsupportedNumber(value: number, source: string): boolean {
    if (!Number.isFinite(value)) {
        return true;
    }

    const serializedValue = JSON.stringify(value)!;
    return source !== serializedValue &&
        canonicalJsonNumber(source) !== canonicalJsonNumber(serializedValue);
}

// Matches strings, containers, and number literals in valid JSON. Scanning
// the source avoids invoking a JSON.parse reviver once per JSON value.
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[[{]|[\]}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

// JSON.parse already checked the syntax. Binary64 round-trips 15 significant
// decimal digits. A two-digit exponent keeps these short numbers in normal range.
const SHORT_DECIMAL = /^-?[\d.]{1,15}(?:[eE][+-]?\d{1,2})?$/;

function rejectUnsupportedNumber(source: string): void {
    if (SHORT_DECIMAL.test(source)) {
        return;
    }
    if (isUnsupportedNumber(Number(source), source)) {
        throw new UnsupportedNumberError();
    }
}

function validateJsonSource(source: string): void {
    let depth = 0;
    for (const match of source.matchAll(JSON_TOKEN)) {
        const token = match[0];
        if (token === "[" || token === "{") {
            depth++;
            if (depth > MAX_JSON_DEPTH) {
                throw new JsonNestingTooDeepError();
            }
        } else if (token === "]" || token === "}") {
            depth--;
        } else if (token[0] !== '"') {
            rejectUnsupportedNumber(token);
        }
    }
}

function decodePayloadBody(body: string | Uint8Array): string {
    if (typeof body === "string") {
        return body;
    }
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
        throw new InvalidPayloadError("Invalid JSON");
    }
}

function parseAndValidateJson(text: string): JsonValue {
    try {
        const json: unknown = JSON.parse(text);
        validateJsonSource(text);
        // JSON.parse only creates JSON values; source validation also rules out non-finite numbers.
        return json as JsonValue;
    } catch (error) {
        if (error instanceof RangeError || error instanceof JsonNestingTooDeepError) {
            throw new JsonNestingTooDeepError();
        }
        if (error instanceof UnsupportedNumberError || error instanceof InvalidPayloadError) {
            throw error;
        }
        throw new InvalidPayloadError("Invalid JSON");
    }
}

function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The top-level Payload domain rule, shared by requests and log replay. */
export function isNonNullPayload<T>(value: T): value is Exclude<T, null> {
    return value !== null;
}

function extractPayloadValue(json: JsonValue): Payload {
    if (!isJsonObject(json)) {
        throw new InvalidPayloadError("Missing payload key");
    }
    if (!("payload" in json)) {
        throw new InvalidPayloadError("Missing payload key");
    }
    const payload = json.payload;
    if (!isNonNullPayload(payload)) {
        throw new InvalidPayloadError("Null payload not allowed");
    }
    return payload;
}

export function parsePayloadBody(body: string | Uint8Array): Payload {
    const text = decodePayloadBody(body);
    const json = parseAndValidateJson(text);
    return extractPayloadValue(json);
}

export interface ReadPayloadOptions {
    maxBytes?: number;
    // Declared body length, e.g. a Content-Length header. Only used to reject
    // early; the streamed byte count is always enforced.
    contentLength?: string | null;
}

function declaresTooManyBytes(contentLength: string | null | undefined, maxBytes: number): boolean {
    return contentLength != null && parseInt(contentLength) > maxBytes;
}

export async function readAndValidatePayload(
    stream: ReadableStream<Uint8Array> | null,
    options: ReadPayloadOptions = {},
): Promise<Payload> {
    const { maxBytes = DEFAULT_MAX_PAYLOAD_SIZE, contentLength } = options;
    if (declaresTooManyBytes(contentLength, maxBytes)) {
        throw new PayloadTooLargeError();
    }
    if (stream === null) {
        return parsePayloadBody("");
    }

    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let bodySize = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            bodySize += value.byteLength;
            if (bodySize > maxBytes) {
                await reader.cancel();
                throw new PayloadTooLargeError();
            }
            chunks.push(value);
        }
    } catch (error) {
        if (error instanceof PayloadTooLargeError) {
            throw error;
        }
        try {
            await reader.cancel();
        } catch (cancelError) {
            // The stream may already be closed or errored.
            void cancelError;
        }
        // An interrupted upload is invalid input, not evidence of a size violation.
        throw new InvalidPayloadError("Invalid JSON");
    } finally {
        reader.releaseLock();
    }

    const body = new Uint8Array(bodySize);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return parsePayloadBody(body);
}

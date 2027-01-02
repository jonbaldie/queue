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

// JSON.parse has checked the syntax. Without an exponent, a number that
// needs a precision check must have at least 16 digits. Its digits and
// decimal point must therefore cover a whole aligned block of eight bytes.
function canSkipTokenScan(bytes: Uint8Array): boolean {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 8) * 2);
    let opens = 0;

    // Count even openers inside strings: the total bounds nesting depth.
    // A possible exponent or excessive depth needs the exact token scan.
    function checkStructure(start: number, end: number): boolean {
        for (let j = start; j < end; j++) {
            const c = bytes[j];
            if (c === 69 || c === 101) return false; // E or e
            if (c === 91 || c === 123) opens++; // [ or {
        }
        return opens <= MAX_JSON_DEPTH;
    }

    for (let i = words.length - 2; i >= 0; i -= 2) {
        const a = words[i];
        const b = words[i + 1];
        // If all bytes are below 64, adding 0x52 sets the high bit for
        // '.' (0x2e) and above, with no carry between bytes. All eight
        // high bits set means we cannot rule out a long number.
        const special = (a | b) & 0xc0c0c0c0;
        const high = (a + 0x52525252) & (b + 0x52525252);
        const possibleNumber = (~high & 0x80808080) === 0;
        if (special | Number(possibleNumber)) {
            if (!special || !checkStructure(i * 4, i * 4 + 8)) return false;
        }
    }
    return checkStructure(words.length * 4, bytes.byteLength);
}

function validateJsonSource(source: string, ownedBytes?: Uint8Array): void {
    if (ownedBytes && canSkipTokenScan(ownedBytes)) return;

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

function parseAndValidateJson(text: string, ownedBytes?: Uint8Array): JsonValue {
    try {
        const json: unknown = JSON.parse(text);
        validateJsonSource(text, ownedBytes);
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
    // Only the private copy is guaranteed to stay identical to the decoded input.
    const text = decodePayloadBody(body);
    return extractPayloadValue(parseAndValidateJson(text, body));
}

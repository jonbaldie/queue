import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1.0";
import {
    DEFAULT_MAX_PAYLOAD_SIZE,
    InvalidPayloadError,
    JsonNestingTooDeepError,
    MAX_JSON_DEPTH,
    parsePayloadBody,
    PayloadTooLargeError,
    readAndValidatePayload,
    UnsupportedNumberError,
} from "../src/payload.ts";

Deno.test("payload: parses valid payload from JSON string", () => {
    const result = parsePayloadBody('{"payload":"hello world"}');
    assertEquals(result, "hello world");
});

Deno.test("payload: rejects JSON without payload key", () => {
    const error = assertThrows(
        () => parsePayloadBody('{"data":"hello"}'),
        InvalidPayloadError,
        "Missing payload key",
    );
    assertEquals(error.message, "Missing payload key");
});

Deno.test("payload: rejects non-object JSON", () => {
    const error = assertThrows(
        () => parsePayloadBody('"just a string"'),
        InvalidPayloadError,
        "Missing payload key",
    );
    assertEquals(error.message, "Missing payload key");
});

Deno.test("payload: rejects null payload", () => {
    const error = assertThrows(
        () => parsePayloadBody('{"payload":null}'),
        InvalidPayloadError,
        "Null payload not allowed",
    );
    assertEquals(error.message, "Null payload not allowed");
});

Deno.test("payload: rejects malformed JSON string", () => {
    const error = assertThrows(
        () => parsePayloadBody('{invalid json}'),
        InvalidPayloadError,
        "Invalid JSON",
    );
    assertEquals(error.message, "Invalid JSON");
});

Deno.test("payload: parses valid UTF-8 Uint8Array payload", () => {
    const bytes = new TextEncoder().encode('{"payload":"héllo 🌍"}');
    const result = parsePayloadBody(bytes);
    assertEquals(result, "héllo 🌍");
});

Deno.test("payload: rejects invalid UTF-8 bytes", () => {
    const invalidUtf8 = Uint8Array.of(
        ...new TextEncoder().encode('{"payload":"caf'),
        0xe9,
        ...new TextEncoder().encode('"}'),
    );
    const error = assertThrows(
        () => parsePayloadBody(invalidUtf8),
        InvalidPayloadError,
        "Invalid JSON",
    );
    assertEquals(error.message, "Invalid JSON");
});

Deno.test("payload: accepts nesting within limit", () => {
    const depth = 50;
    const nested = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    const result = parsePayloadBody(`{"payload":${nested}}`);
    assertEquals(Array.isArray(result), true);
});

Deno.test("payload: accepts nesting at exactly MAX_JSON_DEPTH", () => {
    // 1 level for outer {"payload": ...} + (MAX_JSON_DEPTH - 1) levels = MAX_JSON_DEPTH
    const depth = MAX_JSON_DEPTH - 1;
    const nested = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    const result = parsePayloadBody(`{"payload":${nested}}`);
    assertEquals(Array.isArray(result), true);
});

Deno.test("payload: rejects nesting exceeding MAX_JSON_DEPTH", () => {
    // 1 level for outer {"payload": ...} + MAX_JSON_DEPTH levels = MAX_JSON_DEPTH + 1
    const depth = MAX_JSON_DEPTH;
    const nested = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    assertThrows(
        () => parsePayloadBody(`{"payload":${nested}}`),
        JsonNestingTooDeepError,
    );
});

Deno.test("payload: rejects nesting causing parser stack overflow (RangeError)", () => {
    const depth = 100_000;
    const nested = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    assertThrows(
        () => parsePayloadBody(`{"payload":${nested}}`),
        JsonNestingTooDeepError,
    );
});

Deno.test("payload: accepts valid and safe numbers", () => {
    assertEquals(parsePayloadBody('{"payload":42}'), 42);
    assertEquals(parsePayloadBody('{"payload":-123456789012345}'), -123456789012345);
    assertEquals(parsePayloadBody('{"payload":9007199254740992}'), 9007199254740992);
    assertEquals(parsePayloadBody('{"payload":1.5}'), 1.5);
    assertEquals(parsePayloadBody('{"payload":1e3}'), 1000);
});

Deno.test("payload: preserves decimal precision across exponent and significand widths", () => {
    assertEquals(
        parsePayloadBody('{"payload":[-1.25e-99,999999999999999E+99,1.500e+002,5e-324]}'),
        [-1.25e-99, 9.99999999999999e113, 150, 5e-324],
    );
    for (const number of ["-9007199254740993e+0", "1.0000000000000001e-99", "1E+309", "1e-324"]) {
        assertThrows(() => parsePayloadBody(`{"payload":[${number}]}`), UnsupportedNumberError);
    }
});

Deno.test("payload: reads the same bytes as the UTF-8 decoder for custom views", () => {
    class View extends Uint8Array {
        override get byteLength() {
            return 0;
        }
    }
    const bytes = new View(new TextEncoder().encode('{"payload":9007199254740993}'));
    assertThrows(() => parsePayloadBody(bytes), UnsupportedNumberError);
});

Deno.test("readAndValidatePayload: checks number precision at every byte alignment", async () => {
    for (let pad = 0; pad < 8; pad++) {
        const prefix = `{"payload":["雪",1.25,${" ".repeat(pad)}`;
        for (const number of ["9007199254740993", "1234567.8901234561", "1E309", "1e-324"]) {
            const body = new Response(`${prefix}${number}]}`).body;
            await assertRejects(() => readAndValidatePayload(body), UnsupportedNumberError);
        }
        const body = new Response(`${prefix}9007199254740992,0.125]}`).body;
        assertEquals(await readAndValidatePayload(body), ["雪", 1.25, 9007199254740992, 0.125]);
    }
});

Deno.test("readAndValidatePayload: checks nesting but ignores delimiters and numbers in strings", async () => {
    const label = "[".repeat(MAX_JSON_DEPTH + 1) + "9007199254740993";
    const valid = new Response(JSON.stringify({ payload: label })).body;
    assertEquals(await readAndValidatePayload(valid), label);
    const nested = "[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH);
    const deep = new Response(`{"payload":${nested}}`).body;
    await assertRejects(() => readAndValidatePayload(deep), JsonNestingTooDeepError);
});

Deno.test("readAndValidatePayload: checks a number even when a later key replaces it", async () => {
    const body = new Response('{"payload":9007199254740993,"payload":0.125}').body;
    await assertRejects(() => readAndValidatePayload(body), UnsupportedNumberError);
});

Deno.test("payload: rejects non-finite number literals", () => {
    assertThrows(
        () => parsePayloadBody('{"payload":1e400}'),
        UnsupportedNumberError,
        "Payload contains an unsupported number",
    );
});

Deno.test("payload: rejects unsafe integers with precision loss", () => {
    assertThrows(
        () => parsePayloadBody('{"payload":9007199254740993}'),
        UnsupportedNumberError,
        "Payload contains an unsupported number",
    );
});

Deno.test("payload: rejects underflowing numbers", () => {
    assertThrows(
        () => parsePayloadBody('{"payload":1e-400}'),
        UnsupportedNumberError,
        "Payload contains an unsupported number",
    );
});

Deno.test("payload: rejects inexact decimal numbers that lose precision", () => {
    assertThrows(
        () => parsePayloadBody('{"payload":1.234567890123456789}'),
        UnsupportedNumberError,
        "Payload contains an unsupported number",
    );
});

Deno.test("readAndValidatePayload: rejects null stream as InvalidPayloadError", async () => {
    await assertRejects(
        () => readAndValidatePayload(null),
        InvalidPayloadError,
        "Invalid JSON",
    );
});

Deno.test("readAndValidatePayload: reads and parses stream within size limit", async () => {
    const bytes = new TextEncoder().encode('{"payload":"streamed-data"}');
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    const result = await readAndValidatePayload(stream);
    assertEquals(result, "streamed-data");
});

Deno.test("readAndValidatePayload: reassembles payload split across multiple chunks", async () => {
    const part1 = new TextEncoder().encode('{"pay');
    const part2 = new TextEncoder().encode('load":"multi-');
    const part3 = new TextEncoder().encode('chunk"}');
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(part1);
            controller.enqueue(part2);
            controller.enqueue(part3);
            controller.close();
        },
    });
    const result = await readAndValidatePayload(stream);
    assertEquals(result, "multi-chunk");
});


Deno.test("readAndValidatePayload: respects custom maxBytes limit", async () => {
    const bytes = new TextEncoder().encode('{"payload":"12345"}');
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    // Stream size is 19 bytes. Set maxBytes to 10.
    await assertRejects(
        () => readAndValidatePayload(stream, { maxBytes: 10 }),
        PayloadTooLargeError,
        "Payload too large",
    );
});

Deno.test("readAndValidatePayload: rejects stream when size limit is exceeded", async () => {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(50));
            controller.enqueue(new Uint8Array(50));
        },
    });
    await assertRejects(
        () => readAndValidatePayload(stream, { maxBytes: 40 }),
        PayloadTooLargeError,
        "Payload too large",
    );
});

Deno.test("readAndValidatePayload: throws InvalidPayloadError when stream errors", async () => {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(10));
            controller.error(new Error("network error"));
        },
    });
    await assertRejects(
        () => readAndValidatePayload(stream),
        InvalidPayloadError,
        "Invalid JSON",
    );
});

Deno.test("readAndValidatePayload: accepts exactly 1 MiB payload", async () => {
    const emptyPayloadBody = '{"payload":""}';
    const bodyText = `{"payload":"${"x".repeat(DEFAULT_MAX_PAYLOAD_SIZE - emptyPayloadBody.length)}"}`;
    const bodyBytes = new TextEncoder().encode(bodyText);
    assertEquals(bodyBytes.byteLength, DEFAULT_MAX_PAYLOAD_SIZE);

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bodyBytes);
            controller.close();
        },
    });
    const result = await readAndValidatePayload(stream);
    if (typeof result !== "string") {
        throw new Error("Expected string payload");
    }
    assertEquals(result.length, DEFAULT_MAX_PAYLOAD_SIZE - emptyPayloadBody.length);
});

Deno.test("readAndValidatePayload: rejects exactly 1 MiB + 1 byte", async () => {
    const emptyPayloadBody = '{"payload":""}';
    const bodyText = `{"payload":"${"x".repeat(DEFAULT_MAX_PAYLOAD_SIZE - emptyPayloadBody.length + 1)}"}`;
    const bodyBytes = new TextEncoder().encode(bodyText);
    assertEquals(bodyBytes.byteLength, DEFAULT_MAX_PAYLOAD_SIZE + 1);

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bodyBytes);
            controller.close();
        },
    });
    await assertRejects(
        () => readAndValidatePayload(stream),
        PayloadTooLargeError,
        "Payload too large",
    );
});

Deno.test("readAndValidatePayload: rejects an oversized declared content length before reading the body", async () => {
    const bytes = new TextEncoder().encode('{"payload":"small"}');
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    await assertRejects(
        () => readAndValidatePayload(stream, { maxBytes: 100, contentLength: "101" }),
        PayloadTooLargeError,
        "Payload too large",
    );

    assertEquals(stream.locked, false);
    const { value } = await stream.getReader().read();
    assertEquals(value, bytes);
});

Deno.test("readAndValidatePayload: accepts a declared content length exactly at the limit", async () => {
    const bytes = new TextEncoder().encode('{"payload":"12345"}');
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    const result = await readAndValidatePayload(stream, { maxBytes: 19, contentLength: "19" });
    assertEquals(result, "12345");
});

Deno.test("payload errors expose their declared names", async () => {
    const invalid = assertThrows(
        () => parsePayloadBody("{"),
        InvalidPayloadError,
    );
    assertEquals(invalid.name, "InvalidPayloadError");

    const nested = `[${"[".repeat(MAX_JSON_DEPTH)}0${"]".repeat(MAX_JSON_DEPTH)}]`;
    const nestingError = assertThrows(
        () => parsePayloadBody(`{"payload":${nested}}`),
        JsonNestingTooDeepError,
    );
    assertEquals(nestingError.name, "JsonNestingTooDeepError");

    const unsupportedNumber = assertThrows(
        () => parsePayloadBody('{"payload":9007199254740993}'),
        UnsupportedNumberError,
    );
    assertEquals(unsupportedNumber.name, "UnsupportedNumberError");

    const oversized = await assertRejects(
        () =>
            readAndValidatePayload(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(2));
                        controller.close();
                    },
                }),
                { maxBytes: 1 },
            ),
        PayloadTooLargeError,
    );
    assertEquals(oversized.name, "PayloadTooLargeError");
});

for (const contentLength of ["5", "not-a-number", "", null]) {
    Deno.test(`readAndValidatePayload: enforces streamed limit when content length is ${JSON.stringify(contentLength)}`, async () => {
        let cancelObserved = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(50));
                controller.enqueue(new Uint8Array(50));
            },
            cancel() {
                cancelObserved = true;
            },
        });
        await assertRejects(
            () => readAndValidatePayload(stream, { maxBytes: 40, contentLength }),
            PayloadTooLargeError,
            "Payload too large",
        );
        assertEquals(cancelObserved, true);
    });
}

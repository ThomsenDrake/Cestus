import { HelixError, g, readBatch, writeBatch } from "@helix-db/helix-db";
import { describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  HelixClientError,
  HelixTelemetryPreconditionError
} from "../src/index.js";

const TELEMETRY_OFF_ENV = {
  DO_NOT_TRACK: "1",
  HELIX_TELEMETRY_LEVEL: "off"
} as const;

function sampleReadBatch() {
  return readBatch().varAs("nodes", g().nWithLabel("Record").has("_db", "db1").valueMap()).returning(["nodes"]);
}

function sampleWriteBatch() {
  return writeBatch().varAs("created", g().addN("Record", { _db: "db1", stableKey: "rec:1" })).returning(["created"]);
}

function jsonResponse(status: number, body: unknown, statusText = ""): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" }
  });
}

describe("HelixClient per-query timeout enforcement", () => {
  it("aborts and rejects hanging executeRead queries once timeoutMs elapses", async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchImpl: typeof fetch = (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      timeoutMs: 25,
      fetchImpl,
      retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 5 }
    });

    await expect(client.executeRead(sampleReadBatch())).rejects.toThrow(/timed out after 25ms/);
    expect(observedSignal?.aborted).toBe(true);
  });

  it("aborts and rejects hanging executeWrite queries without retrying", async () => {
    let attempts = 0;
    const fetchImpl: typeof fetch = (_input, init) => {
      attempts += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      timeoutMs: 25,
      fetchImpl,
      retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 5, retryPreCommitWrites: true }
    });

    await expect(client.executeWrite(sampleWriteBatch())).rejects.toThrow(/write query timed out after 25ms/);
    expect(attempts).toBe(1);
  });

  it("enforces timeoutMs on executeRawRead even if a fetch ignores AbortSignal", async () => {
    const fetchImpl: typeof fetch = () => new Promise<Response>(() => {});
    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      timeoutMs: 20,
      fetchImpl
    });

    await expect(
      client.executeRawRead({
        request_type: "read",
        query_name: null,
        query: { read: { entries: [], returns: [] } }
      })
    ).rejects.toThrow(/read query timed out after 20ms/);
  });

  it("validates timeoutMs and retry configuration bounds", () => {
    expect(() => new HelixClient({ url: "http://127.0.0.1:6969", timeoutMs: 0 })).toThrow(HelixClientError);
    expect(() => new HelixClient({ url: "http://127.0.0.1:6969", retry: { maxRetries: -1 } })).toThrow(HelixClientError);
    expect(() =>
      new HelixClient({ url: "http://127.0.0.1:6969", retry: { initialDelayMs: 200, maxDelayMs: 100 } })
    ).toThrow(HelixClientError);
    expect(() =>
      new HelixClient({ url: "http://127.0.0.1:6969", retry: { backoffMultiplier: 0.5 } })
    ).toThrow(HelixClientError);
  });
});

describe("HelixClient bounded exponential backoff retries", () => {
  it("retries reads on 429 index_backpressure and 429 query_memory_limit_exceeded with exponential backoff", async () => {
    const sleeps: number[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(429, { error: "index_backpressure", msg: "queue full", retryable: true }, "Too Many Requests")
      )
      .mockResolvedValueOnce(
        jsonResponse(429, { error: "query_memory_limit_exceeded", msg: "memory limit" }, "Too Many Requests")
      )
      .mockResolvedValueOnce(jsonResponse(200, { nodes: [{ $id: 1, $label: "Record", _db: "db1", stableKey: "rec:1" }] }));

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      fetchImpl: fetchMock,
      retry: {
        maxRetries: 3,
        initialDelayMs: 50,
        maxDelayMs: 150,
        backoffMultiplier: 2,
        sleep: async (ms) => {
          sleeps.push(ms);
        }
      }
    });

    const result = await client.executeRead<{ nodes: unknown[] }>(sampleReadBatch());
    expect(result.nodes).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([50, 100]);
  });

  it("retries idempotent reads on HTTP 408 and stops once maxRetries is exhausted", async () => {
    const sleeps: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse(408, { error: "query_deadline_exceeded", msg: "deadline exceeded" }, "Request Timeout")
    );

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      fetchImpl: fetchMock,
      retry: {
        maxRetries: 3,
        initialDelayMs: 40,
        maxDelayMs: 100,
        backoffMultiplier: 2,
        sleep: async (ms) => {
          sleeps.push(ms);
        }
      }
    });

    let caught: unknown;
    try {
      await client.executeRead(sampleReadBatch());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HelixClientError);
    expect((caught as HelixClientError).causeError).toBeInstanceOf(HelixError);
    expect(((caught as HelixClientError).causeError as HelixError).statusCode).toBe(408);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([40, 80, 100]);
  });

  it("never retries reads on 400, 404, 500, 503, or 429 marked retryable=false", async () => {
    const cases: readonly { status: number; body: Record<string, unknown> }[] = [
      { status: 400, body: { error: "invalid_query_json", msg: "bad query" } },
      { status: 404, body: { error: "index_not_found", msg: "missing index" } },
      { status: 500, body: { error: "internal_error", msg: "boom" } },
      { status: 503, body: { error: "unavailable", msg: "closed" } },
      { status: 429, body: { error: "index_backpressure", msg: "blocked", retryable: false } }
    ];

    for (const testCase of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(testCase.status, testCase.body));
      const client = new HelixClient({
        url: "http://127.0.0.1:6969",
        env: TELEMETRY_OFF_ENV,
        fetchImpl: fetchMock,
        retry: { maxRetries: 3, initialDelayMs: 1, sleep: async () => {} }
      });

      await expect(client.executeRead(sampleReadBatch())).rejects.toThrow(HelixClientError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("does not retry writes by default even on 429 index_backpressure or 408", async () => {
    for (const response of [
      jsonResponse(429, { error: "index_backpressure", msg: "queue full", retryable: true }),
      jsonResponse(408, { error: "query_deadline_exceeded", msg: "timeout" }),
      jsonResponse(409, { error: "transaction_conflict", msg: "conflict", retryable: true })
    ]) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
      const client = new HelixClient({
        url: "http://127.0.0.1:6969",
        env: TELEMETRY_OFF_ENV,
        fetchImpl: fetchMock,
        retry: { maxRetries: 3, initialDelayMs: 1, sleep: async () => {} }
      });

      await expect(client.executeWrite(sampleWriteBatch())).rejects.toThrow(HelixClientError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("retries writes only on proven pre-commit 429 index_backpressure / 409 transaction_conflict when opted in", async () => {
    const sleeps: number[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(429, { error: "index_backpressure", msg: "backlog full", retryable: true })
      )
      .mockResolvedValueOnce(
        jsonResponse(409, { error: "transaction_conflict", msg: "retry conflict", retryable: true })
      )
      .mockResolvedValueOnce(jsonResponse(200, { created: [{ $id: 42 }] }));

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      fetchImpl: fetchMock,
      retry: {
        maxRetries: 3,
        initialDelayMs: 25,
        maxDelayMs: 200,
        retryPreCommitWrites: true,
        sleep: async (ms) => {
          sleeps.push(ms);
        }
      }
    });

    const written = await client.executeWrite<{ created: Array<{ $id: number }> }>(sampleWriteBatch());
    expect(written.created[0]?.$id).toBe(42);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([25, 50]);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["x-helix-await-durable"]).toBe("true");
  });

  it("never retries writes on 408, 429 query_memory_limit_exceeded, 409 unique_constraint_violation, or 500 even when opted in", async () => {
    const nonRetryableWriteCases = [
      jsonResponse(408, { error: "query_deadline_exceeded", msg: "timeout" }),
      jsonResponse(429, { error: "query_memory_limit_exceeded", msg: "oom" }),
      jsonResponse(409, { error: "unique_constraint_violation", msg: "duplicate", retryable: false }),
      jsonResponse(400, { error: "invalid_request", msg: "bad" }),
      jsonResponse(500, { error: "internal_error", msg: "unknown" })
    ];

    for (const response of nonRetryableWriteCases) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
      const client = new HelixClient({
        url: "http://127.0.0.1:6969",
        env: TELEMETRY_OFF_ENV,
        fetchImpl: fetchMock,
        retry: { maxRetries: 3, initialDelayMs: 1, retryPreCommitWrites: true, sleep: async () => {} }
      });

      await expect(client.executeWrite(sampleWriteBatch())).rejects.toThrow(HelixClientError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("preserves fail-closed telemetry check before any write fetch and rejects non-read payloads in executeRawRead", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "basic" },
      fetchImpl: fetchMock
    });

    await expect(client.executeWrite(sampleWriteBatch())).rejects.toThrow(HelixTelemetryPreconditionError);
    await expect(
      client.executeRawRead({
        request_type: "write",
        query_name: null,
        query: { write: { entries: [], returns: [] } }
      })
    ).rejects.toThrow(/only permits read requests/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves /v2/query against the server root when the configured URL includes a path or query string", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, { nodes: [] }));
    const client = new HelixClient({
      url: "http://127.0.0.1:6969/custom/prefix?token=ignored",
      env: TELEMETRY_OFF_ENV,
      fetchImpl: fetchMock
    });

    await client.executeRead(sampleReadBatch());
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:6969/v2/query");
  });
});

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ApiClient } from "./api-client";
import { desktopBackendRequest, isDesktopTauriRuntime } from "./desktop-auth";

vi.mock("./desktop-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./desktop-auth")>();
  return {
    ...actual,
    isDesktopTauriRuntime: vi.fn((): boolean => false),
    desktopBackendRequest: vi.fn(),
  };
});

function mockFetchOnce(payload: unknown, ok = true, status = 200) {
  global.fetch = vi.fn().mockResolvedValue({
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    json: () => Promise.resolve(payload),
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("ApiClient.testKey UI states", () => {
  it("maps valid list probes to valid", async () => {
    mockFetchOnce({ valid: true, rate_limited: false, error_code: null, message: "Key verified for gemini." });
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("valid");
    expect(res.message).toContain("verified");
  });

  it("maps 400 API_KEY_INVALID / 401 / 403 to invalid", async () => {
    for (const code of ["auth_error"]) {
      mockFetchOnce({ valid: false, rate_limited: false, error_code: code, message: "Key was rejected." });
      const res = await ApiClient.testKey("gemini", "k");
      expect(res.status).toBe("invalid");
    }
  });

  it("maps 429 to rate_limited with a key-is-valid message", async () => {
    mockFetchOnce({
      valid: false,
      rate_limited: true,
      error_code: "rate_limited",
      message: "Key is valid; quota or rate limit reached right now.",
    });
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("rate_limited");
    expect(res.message).toContain("Key is valid");
  });

  it("maps 404 model to model_unavailable with alternatives", async () => {
    mockFetchOnce({
      valid: true,
      rate_limited: false,
      error_code: "model_not_found",
      message: "Key is valid; model gemini-3.8-flash is not available to this key.",
      available_models: ["gemini-2.0-flash"],
    });
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("model_unavailable");
    expect(res.availableModels).toContain("gemini-2.0-flash");
  });

  it("maps timeouts to unreachable, never invalid", async () => {
    mockFetchOnce({
      valid: false,
      rate_limited: false,
      error_code: "unreachable",
      message: "Couldn't reach Google; try again.",
    });
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("unreachable");
  });

  it("maps endpoint rate limits (HTTP 429) to rate_limited", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      json: () => Promise.resolve({}),
    }) as unknown as typeof fetch;
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("rate_limited");
  });

  it("maps network failures to unreachable, never invalid", async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed")) as unknown as typeof fetch;
    const res = await ApiClient.testKey("gemini", "k");
    expect(res.status).toBe("unreachable");
  });

  it("never surfaces key material in results", async () => {
    const canary = "sk-CANARY-9f8e7d6c5b4a";
    mockFetchOnce({ valid: false, rate_limited: false, error_code: "auth_error", message: "Key was rejected." });
    const res = await ApiClient.testKey("gemini", canary);
    expect(JSON.stringify(res)).not.toContain(canary);
    expect(document.body.innerHTML).not.toContain(canary);
  });
});

describe("ApiClient.startRunStream terminal handling", () => {
  function mockStreamFetch(chunks: string[]) {
    const encoder = new TextEncoder();
    const queue = chunks.map((c) => encoder.encode(c));
    let i = 0;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      body: {
        getReader() {
          return {
            async read() {
              if (i >= queue.length) return { done: true, value: undefined };
              const value = queue[i++];
              return { done: false, value };
            },
          };
        },
      },
    }) as unknown as typeof fetch;
  }

  const baseArgs = {
    question: "Why do hummingbirds hum?",
    minutes: 3,
    confirmedTier: 3,
    providerKeys: { groq: "k" },
    selection: { selected: [], pins: {} },
    usage: [],
  };

  it("resolves a successful run with the final answer events", async () => {
    mockStreamFetch([
      `data: ${JSON.stringify({ event_type: "execution.completed", data: { answer: "42" } })}\n\n`,
      `data: ${JSON.stringify({ event_type: "run.finished", status: "completed", usage: [] })}\n\n`,
    ]);
    const seen: unknown[] = [];
    const res = await ApiClient.startRunStream(baseArgs, (e) => seen.push(e));
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1]?.body).toContain('"confirmed_tier":3');
    expect(res.status).toBe("completed");
    expect(seen).toHaveLength(2);
  });

  it("resolves a failed run with safe diagnostics (does not reject)", async () => {
    mockStreamFetch([
      `data: ${JSON.stringify({ event_type: "execution.started" })}\n\n`,
      `data: ${JSON.stringify({
        event_type: "run.finished",
        status: "failed",
        usage: [],
        stage: "planning",
        error_code: "no_usable_models",
        error_class: "RuntimeError",
        message: "Run failed during planning (no_usable_models). Check your provider keys and quota, then try again.",
      })}\n\n`,
    ]);
    const res = await ApiClient.startRunStream(baseArgs, () => {});
    expect(res.status).toBe("failed");
    expect(res.stage).toBe("planning");
    expect(res.errorCode).toBe("no_usable_models");
    expect(res.errorClass).toBe("RuntimeError");
  });

  it.each([true, false])("handles a stream aborted when run.finished was received: %s", async (finished) => {
    const events: object[] = [{ event_type: "execution.started" }];
    if (finished) events.push({ event_type: "run.finished", status: "cancelled", usage: [] });
    const chunks = events.map((event) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            const value = chunks.shift();
            if (value) return { done: false, value };
            throw new DOMException("The operation was aborted.", "AbortError");
          },
        }),
      },
    }) as unknown as typeof fetch;

    const run = ApiClient.startRunStream(baseArgs, () => {});
    if (finished) expect((await run).status).toBe("cancelled");
    else await expect(run).rejects.toThrow(/aborted/);
  });

  it("rejects a stream that closes without run.finished", async () => {
    mockStreamFetch([
      `data: ${JSON.stringify({ event_type: "execution.started" })}\n\n`,
    ]);
    await expect(ApiClient.startRunStream(baseArgs, () => {})).rejects.toThrow(
      /no run\.finished/i,
    );
  });

  it("rejects an empty stream that closes immediately", async () => {
    mockStreamFetch([]);
    await expect(ApiClient.startRunStream(baseArgs, () => {})).rejects.toThrow(
      /no run\.finished/i,
    );
  });
});

describe("ApiClient accepted outdated quota limits", () => {
  const FIELD = "stale_quota_override_provider_ids";
  const selection = { selected: [], pins: {} };
  const sentBody = () => JSON.parse(vi.mocked(global.fetch).mock.calls[0][1]?.body as string);
  const run = async (acceptedStaleQuota?: string[]) => {
    global.fetch = vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify({ event_type: "run.finished", status: "completed" })}\n\n`));
    await ApiClient.startRunStream(
      { question: "Why?", minutes: 3, confirmedTier: 3, providerKeys: { groq: "k" }, selection, usage: [], acceptedStaleQuota },
      () => {},
    );
    return sentBody();
  };

  it("are sent with the preflight and the run", async () => {
    mockFetchOnce({ feasible: true });
    await ApiClient.preflight("Why?", 3, [], { groq: "k" }, selection, ["groq", "gemini"]);
    expect(sentBody()[FIELD]).toEqual(["groq", "gemini"]);
    expect((await run(["groq", "gemini"]))[FIELD]).toEqual(["groq", "gemini"]);
  });

  it("are left out of a normal request", async () => {
    mockFetchOnce({ feasible: true });
    await ApiClient.preflight("Why?", 3, [], { groq: "k" }, selection);
    expect(sentBody()).not.toHaveProperty(FIELD);
    expect(await run()).not.toHaveProperty(FIELD);
    expect(await run([])).not.toHaveProperty(FIELD);
  });

  it("reach the desktop backend as well", async () => {
    vi.mocked(isDesktopTauriRuntime).mockReturnValue(true);
    vi.mocked(desktopBackendRequest).mockResolvedValue({ feasible: true });
    try {
      await ApiClient.preflight("Why?", 3, [], { groq: "k" }, selection, ["groq"]);
      expect(desktopBackendRequest).toHaveBeenCalledWith({ op: "preflight", body: expect.objectContaining({ [FIELD]: ["groq"] }) });
    } finally {
      vi.mocked(isDesktopTauriRuntime).mockReturnValue(false);
    }
  });
});

describe("ApiClient.freshness desktop abort", () => {
  it("rejects without invoking desktopBackendRequest when signal is already aborted", async () => {
    vi.mocked(isDesktopTauriRuntime).mockReturnValue(true);
    const controller = new AbortController();
    controller.abort(new DOMException("Already aborted.", "AbortError"));
    try {
      await expect(ApiClient.freshness(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(desktopBackendRequest).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isDesktopTauriRuntime).mockReturnValue(false);
    }
  });
});

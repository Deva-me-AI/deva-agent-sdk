/** One HTTP exchange with the Deva API for the payout methods. No retries, no payment replay, no redirects. */
export interface PayoutTransport {
  baseUrl: string;
  fetch: typeof fetch;
  timeoutMs: number;
  streamSubmit: boolean;
}

export function useSubmitStream(fetchImpl: typeof fetch): boolean {
  return fetchImpl === globalThis.fetch &&
    typeof window === "undefined" && typeof process !== "undefined" &&
    Object.prototype.toString.call(process) === "[object process]" &&
    process.release?.name === "node" && (process as { type?: string }).type !== "renderer";
}

export interface PayoutResponse {
  status: number;
  body: unknown;
  /** The answer was a redirect, which is never followed. */
  redirected: boolean;
  /** The body was not JSON. */
  unreadable: boolean;
  retryAfterSeconds?: number;
}

/** The request did not produce an answer. `sent` is false only when no byte can have reached the server. */
export class PayoutTransportError extends Error {
  constructor(
    message: string,
    public readonly sent: boolean,
    public readonly timedOut: boolean
  ) {
    super(message);
    this.name = "PayoutTransportError";
  }
}

const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
]);

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function retryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw || !/^[0-9]{1,6}$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/**
 * Sends one request with one agent key. The key is passed in by the caller and
 * captured once per payout call, so a key swapped on the client mid-call is not used.
 */
export async function payoutRequest(
  transport: PayoutTransport,
  apiKey: string,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; timeoutMs?: number } = {}
): Promise<PayoutResponse> {
  const controller = new AbortController();
  const timeoutMs = Math.min(options.timeoutMs ?? transport.timeoutMs, 2_147_483_647);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}` };
    if (options.body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      // Called without the transport as `this`: a browser's fetch throws when called on another object.
      const doFetch = transport.fetch;
      let body: BodyInit | undefined = options.body === undefined ? undefined : JSON.stringify(options.body);
      // Node fetch can replay a buffered POST on 421. A one-shot stream with
      // an explicit length preserves ordinary JSON framing (no chunked upload).
      const once = path.endsWith("/claim/submit") && transport.streamSubmit;
      if (once && body !== undefined) {
        const bytes = new TextEncoder().encode(body);
        headers["content-length"] = String(bytes.length);
        body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      }
      response = await doFetch(`${transport.baseUrl}${path}`, {
        method,
        headers,
        body,
        ...(once ? { duplex: "half" } : {}),
        redirect: "manual",
        signal: controller.signal
      });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      // Custom fetch errors can contain the request headers and signed body.
      let code: string | undefined;
      try {
        code = errorCode(error);
      } catch {
        // Foreign error properties may themselves throw.
      }
      const known = code !== undefined && NOT_SENT_CODES.has(code);
      const message = timedOut ? `${method} ${path} timed out after ${timeoutMs} ms` : `${method} ${path} did not complete`;
      throw new PayoutTransportError(known ? `${message} (${code})` : message, timedOut || !known, timedOut);
    }

    let status: number;
    let redirected: boolean;
    let retryAfterSeconds: number | undefined;
    let raw: string;
    try {
      status = response.status;
      redirected = (status >= 300 && status < 400) || response.type === "opaqueredirect" || status === 0;
      raw = await response.text();
      retryAfterSeconds = retryAfter(response.headers);
    } catch {
      throw new PayoutTransportError(`${method} ${path} stopped before the answer was complete`, true, controller.signal.aborted);
    }

    let body: unknown = {};
    let unreadable = false;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = { raw: raw.slice(0, 300) };
        unreadable = true;
      }
    }

    return {
      status: status || (redirected ? 302 : 0),
      body,
      redirected,
      unreadable,
      retryAfterSeconds
    };
  } finally {
    clearTimeout(timer);
  }
}

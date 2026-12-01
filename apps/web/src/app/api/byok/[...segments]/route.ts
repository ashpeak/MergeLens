/** Same-origin BYOK transport. Keep the upstream fixed and never log credentials. */
type RouteContext = { params: Promise<{ segments: string[] }> };

const apiBaseUrl = (
  process.env.API_BASE_URL ?? process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000"
).replace(/\/$/, "");

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionCookieName = "mergelens_session";
const maxRequestBytes = 16_384;
const maxResponseBytes = 512_000;

const safeUpstreamErrors = new Set([
  "authentication_required", "invalid_request_origin", "json_required",
  "invalid_configuration", "encryption_unavailable", "not_found",
  "decryption_failed", "byok_request_failed", "test_cooldown",
  "provider_auth_failed", "provider_rate_limited", "provider_endpoint_not_found",
  "provider_rejected_request", "provider_unavailable", "provider_timeout",
  "provider_invalid_response", "provider_unreachable", "unsafe_endpoint"
]);

function jsonError(status: number, code: string, retryAfterSeconds?: number) {
  const retry = code === "test_cooldown" && Number.isInteger(retryAfterSeconds) &&
    retryAfterSeconds! >= 1 && retryAfterSeconds! <= 60 ? retryAfterSeconds : undefined;
  return Response.json({ error: code, ...(retry !== undefined ? { retryAfterSeconds: retry } : {}) }, {
    status,
    headers: {
      "cache-control": "no-store",
      ...(retry !== undefined ? { "retry-after": String(retry) } : {})
    }
  });
}

function isAllowedPath(parts: string[], method: string) {
  if (parts.length === 1 && parts[0] === "credentials") {
    return method === "GET" || method === "POST";
  }
  if (parts.length === 2 && parts[0] === "credentials" && uuid.test(parts[1] ?? "")) {
    return ["GET", "PUT", "DELETE"].includes(method);
  }
  if (parts.length === 3 && parts[0] === "credentials" &&
      uuid.test(parts[1] ?? "") && parts[2] === "test") {
    return method === "POST";
  }
  if (parts.length === 3 && parts[0] === "repositories" &&
      uuid.test(parts[1] ?? "") && parts[2] === "selection") {
    return ["GET", "PUT", "DELETE"].includes(method);
  }
  return false;
}

function expectedBrowserOrigin(request: Request) {
  // Production reverse proxies can give Next an internal request.url host.
  // APP_BASE_URL, when set on the web server, is the canonical browser origin.
  try {
    const configured = process.env.APP_BASE_URL;
    const url = new URL(configured || request.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function onlySessionCookie(header: string | null) {
  if (!header) return null;
  const values = header.split(";").map((part) => part.trim());
  const sessionCookies = values.filter((part) => part.startsWith(`${sessionCookieName}=`));
  if (sessionCookies.length !== 1) return null;
  const value = sessionCookies[0]?.slice(sessionCookieName.length + 1);
  // OAuth creates a base64url random token. Reject malformed cookie material.
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? `${sessionCookieName}=${value}` : null;
}

async function limitedBody(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

type PublicCredential = {
  id: string;
  label: string;
  provider: "openai_compatible";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function publicCredential(value: unknown): PublicCredential | null {
  if (!isObject(value) || typeof value.id !== "string" || !uuid.test(value.id) ||
      typeof value.label !== "string" || typeof value.baseUrl !== "string" ||
      typeof value.model !== "string" || value.provider !== "openai_compatible" ||
      value.hasApiKey !== true || typeof value.createdAt !== "string" ||
      typeof value.updatedAt !== "string") return null;

  // Explicit public-field projection prevents any accidental upstream secret
  // fields (apiKey, encryptedApiKey, iv, tag, etc.) from reaching the browser.
  return {
    id: value.id,
    label: value.label,
    provider: "openai_compatible",
    baseUrl: value.baseUrl,
    model: value.model,
    hasApiKey: true,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  };
}

function publicResponse(parts: string[], method: string, value: unknown): unknown {
  if (parts[0] === "credentials" && parts.length === 3 && parts[2] === "test") {
    return isObject(value) && value.status === "connected" ? { status: "connected" } : null;
  }
  if (parts[0] === "credentials" && parts.length === 1 && method === "GET") {
    if (!Array.isArray(value)) return null;
    const list = value.map(publicCredential);
    return list.every((credential) => credential !== null) ? list : null;
  }
  if (parts[0] === "credentials" && method === "DELETE") {
    return isObject(value) && value.deleted === true ? { deleted: true } : null;
  }
  if (parts[0] === "credentials") return publicCredential(value);
  if (parts[0] === "repositories" && isObject(value) &&
      value.repositoryId === parts[1] &&
      (value.credentialId === null ||
        (typeof value.credentialId === "string" && uuid.test(value.credentialId)))) {
    return { repositoryId: value.repositoryId, credentialId: value.credentialId };
  }
  return null;
}

async function forward(request: Request, context: RouteContext) {
  const { segments } = await context.params;
  if (!isAllowedPath(segments, request.method)) return jsonError(404, "not_found");

  const isMutation = request.method !== "GET";
  const origin = request.headers.get("origin");
  // Enforce browser origin here and again in the API; never invent a trusted Origin.
  if (isMutation && (
    !origin || origin !== expectedBrowserOrigin(request) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )) {
    return jsonError(403, "invalid_request_origin");
  }

  if (isMutation && request.method !== "DELETE" &&
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) {
    return jsonError(415, "json_required");
  }

  const cookie = onlySessionCookie(request.headers.get("cookie"));
  if (!cookie) return jsonError(401, "authentication_required");

  try {
    const expectsBody = isMutation && request.method !== "DELETE";
    if (expectsBody && Number(request.headers.get("content-length")) > maxRequestBytes) {
      return jsonError(413, "invalid_configuration");
    }
    const body = expectsBody ? await limitedBody(request.body, maxRequestBytes) : undefined;
    if (body === null) return jsonError(413, "invalid_configuration");

    const upstream = await fetch(`${apiBaseUrl}/api/byok/${segments.join("/")}`, {
      method: request.method,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(15_000), request.signal]),
      headers: {
        cookie,
        accept: "application/json",
        // Forward the validated *web* Origin. API's allowedOrigins must include
        // APP_BASE_URL even when web and API have different network hosts.
        ...(isMutation ? { origin: origin!, "sec-fetch-site": "same-origin" } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {})
      },
      body
    });

    if (Number(upstream.headers.get("content-length")) > maxResponseBytes) {
      return jsonError(502, "byok_request_failed");
    }
    const responseText = await limitedBody(upstream.body, maxResponseBytes);
    if (responseText === null) return jsonError(502, "byok_request_failed");

    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch {
      return jsonError(502, "byok_request_failed");
    }

    if (!upstream.ok) {
      const code = typeof payload === "object" && payload !== null && "error" in payload
        ? payload.error
        : undefined;
      const safeCode = typeof code === "string" && safeUpstreamErrors.has(code)
        ? code : "byok_request_failed";
      const retry = safeCode === "test_cooldown" && isObject(payload) &&
        typeof payload.retryAfterSeconds === "number" ? payload.retryAfterSeconds : undefined;
      return jsonError(upstream.status, safeCode, retry);
    }

    const projected = publicResponse(segments, request.method, payload);
    if (projected === null) return jsonError(502, "byok_request_failed");
    return Response.json(projected, { headers: { "cache-control": "no-store" } });
  } catch {
    // Never include upstream errors or submitted credentials in a response or log.
    return jsonError(502, "byok_request_failed");
  }
}

export const dynamic = "force-dynamic";
export const GET = forward;
export const POST = forward;
export const PUT = forward;
export const DELETE = forward;

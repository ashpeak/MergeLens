import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

type RequestFactory = typeof httpsRequest;

/**
 * Perform a direct HTTPS request using a DNS answer already checked by the
 * caller. A second resolution at connection time would reintroduce SSRF via
 * DNS rebinding. TLS still validates the *original* hostname and sends its
 * original SNI value, never the raw resolved IP as a certificate identity.
 *
 * This deliberately does not use environment proxy settings, HTTP redirects,
 * or the global fetch connection pool. A proxy could resolve the host again.
 */
export function pinnedHttpsFetch(
  url: string,
  init: RequestInit,
  approvedAddresses: readonly string[],
  requestImpl: RequestFactory = httpsRequest
): Promise<Response> {
  const endpoint = new URL(url);
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  const address = approvedAddresses.find((entry) => isIP(entry) === 4) ??
    approvedAddresses[0];
  if (endpoint.protocol !== "https:" || endpoint.port ||
      endpoint.username || endpoint.password ||
      !address || isIP(address) === 0 ||
      typeof init.body !== "string" || init.method !== "POST") {
    return Promise.reject(new Error("Invalid pinned HTTPS request"));
  }
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const requestOptions: RequestOptions = {
    hostname,
    port: 443,
    path: endpoint.pathname + endpoint.search,
    method: "POST",
    rejectUnauthorized: true,
    // Avoid pooled sockets: every request must use its own validated IP.
    agent: false,
    ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
    headers: {
      ...headers,
      // An upstream should return plain JSON: avoid accepting compressed data
      // and never treat a compressed payload as an unbounded plain-text body.
      "accept-encoding": "identity"
    },
    signal: init.signal ?? undefined,
    lookup: (_host, _options, callback) => {
      callback(null, address, isIP(address));
    }
  };
  return new Promise<Response>((resolve, reject) => {
    const request = requestImpl(requestOptions, (incoming) => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.set(key, value);
        }
      }
      const status = incoming.statusCode ?? 502;
      const noBody = status === 204 || status === 205 || status === 304;
      resolve(new Response(
        noBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
        { status, headers: responseHeaders }
      ));
    });
    request.once("error", reject);
    request.end(init.body);
  });
}

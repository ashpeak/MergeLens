import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { request as httpsRequest } from "node:https";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { pinnedHttpsFetch } from "./pinned-https-transport.js";

function createMockRequest(status = 200, responseText = '{"choices":[]}') {
  const requestFactory = vi.fn((options: Record<string, unknown>,
    onResponse: (response: IncomingMessage) => void) => {
    const request = new EventEmitter() as ClientRequest;
    request.end = vi.fn(() => {
      const incoming = new PassThrough() as IncomingMessage;
      incoming.statusCode = status;
      incoming.headers = {
        "content-type": "application/json",
        ...(status === 302 ? { location: "http://169.254.169.254/metadata" } : {})
      };
      queueMicrotask(() => {
        onResponse(incoming);
        incoming.end(responseText);
      });
      return request;
    });
    return request;
  });
  return {
    requestFactory: requestFactory as unknown as typeof httpsRequest,
    calls: requestFactory
  };
}

describe("pinned HTTPS transport", () => {
  const url = "https://api.vendor.com/v1/chat/completions";
  const init: RequestInit = {
    method: "POST",
    headers: {
      authorization: "Bearer synthetic-test-key",
      "content-type": "application/json"
    },
    body: '{"model":"test"}',
    redirect: "error"
  };

  it("uses the approved IP for the actual socket while validating the original TLS hostname", async () => {
    const { requestFactory, calls } = createMockRequest();
    const response = await pinnedHttpsFetch(
      url, init, ["8.8.8.8", "2606:4700::1111"], requestFactory
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ choices: [] });
    expect(calls).toHaveBeenCalledOnce();
    const options = calls.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      hostname: "api.vendor.com",
      servername: "api.vendor.com",
      path: "/v1/chat/completions",
      port: 443,
      method: "POST",
      rejectUnauthorized: true,
      agent: false,
      headers: expect.objectContaining({
        authorization: "Bearer synthetic-test-key",
        "accept-encoding": "identity"
      })
    });
    const lookup = options.lookup as (
      hostname: string,
      opts: Record<string, unknown>,
      callback: (error: null, address: string, family: number) => void
    ) => void;
    const pinned = vi.fn();
    lookup("api.vendor.com", {}, pinned);
    expect(pinned).toHaveBeenCalledWith(null, "8.8.8.8", 4);
  });

  it("never follows a redirect to a private or metadata address", async () => {
    const { requestFactory, calls } = createMockRequest(302, "redirect");
    const response = await pinnedHttpsFetch(url, init, ["8.8.8.8"], requestFactory);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("169.254.");
    expect(calls).toHaveBeenCalledOnce();
  });

  it("rejects a request without a pinned IP or a POST body", async () => {
    const { requestFactory, calls } = createMockRequest();
    await expect(pinnedHttpsFetch(url, init, [], requestFactory)).rejects.toThrow(
      "Invalid pinned HTTPS request"
    );
    await expect(pinnedHttpsFetch("http://api.vendor.com", init, ["8.8.8.8"],
      requestFactory)).rejects.toThrow("Invalid pinned HTTPS request");
    await expect(pinnedHttpsFetch(url, { method: "GET" }, ["8.8.8.8"],
      requestFactory)).rejects.toThrow("Invalid pinned HTTPS request");
    expect(calls).not.toHaveBeenCalled();
  });

  it("does not include source content or request credentials in thrown errors", async () => {
    const requestFactory = vi.fn(() => {
      const request = new EventEmitter() as ClientRequest;
      request.end = vi.fn(() => {
        queueMicrotask(() => request.emit("error", new Error("connection refused")));
        return request;
      });
      return request;
    });
    await expect(pinnedHttpsFetch(url, init, ["8.8.8.8"],
      requestFactory as unknown as typeof httpsRequest)).rejects.toThrow("connection refused");
    expect(requestFactory).toHaveBeenCalledOnce();
  });
});

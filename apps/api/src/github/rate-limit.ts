const maxRateLimitRetries = 2;
const fallbackRetryDelayMs = 5000;

function parseRetryAfterMs(response: Response) {
  const retryAfter = response.headers.get("retry-after");

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 120_000);
    }
  }

  const rateLimitReset = response.headers.get("x-ratelimit-reset");

  if (rateLimitReset) {
    const resetEpochSeconds = Number(rateLimitReset);

    if (Number.isFinite(resetEpochSeconds)) {
      const delayMs = resetEpochSeconds * 1000 - Date.now();

      if (delayMs > 0 && delayMs < 120_000) {
        return delayMs;
      }
    }
  }

  return fallbackRetryDelayMs;
}

async function isRateLimitResponse(response: Response) {
  if (response.status === 429) {
    return true;
  }

  if (
    response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after"))
  ) {
    return true;
  }

  if (response.status === 403) {
    // GitHub's secondary rate limiter can return 403 without exhausting
    // the ordinary core API quota. Inspect a copy without logging its body.
    try {
      const body = (await response.clone().text()).slice(0, 2048).toLowerCase();
      return body.includes("secondary rate limit") ||
        body.includes("abuse detection");
    } catch {
      return false;
    }
  }

  return false;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function fetchWithRateLimitRetry(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
  sleep: (milliseconds: number) => Promise<void> = delay
): Promise<Response> {
  let lastResponse: Response | undefined;

  for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
    const response = await fetchImpl(url, init);

    if (!(await isRateLimitResponse(response))) {
      return response;
    }

    lastResponse = response;

    if (attempt < maxRateLimitRetries) {
      const retryMs = parseRetryAfterMs(response);
      console.warn("GitHub API rate limited, retrying", {
        status: response.status,
        attempt: attempt + 1,
        retryMs
      });
      await sleep(retryMs);
    }
  }

  return lastResponse!;
}

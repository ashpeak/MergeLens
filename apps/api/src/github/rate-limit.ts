const maxRateLimitRetries = 2;
const fallbackRetryDelayMs = 5000;

function parseRetryAfterMs(response: Response) {
  const retryAfter = response.headers.get("retry-after");

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds * 1000;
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

function isRateLimitResponse(response: Response) {
  if (response.status === 429) {
    return true;
  }

  if (
    response.status === 403 &&
    response.headers.get("x-ratelimit-remaining") === "0"
  ) {
    return true;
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
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  let lastResponse: Response | undefined;

  for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
    const response = await fetchImpl(url, init);

    if (!isRateLimitResponse(response)) {
      return response;
    }

    lastResponse = response;

    if (attempt < maxRateLimitRetries) {
      const retryMs = parseRetryAfterMs(response);
      console.warn("GitHub API rate limited, retrying", {
        url,
        attempt: attempt + 1,
        retryMs
      });
      await delay(retryMs);
    }
  }

  return lastResponse!;
}

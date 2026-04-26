import { createHmac, timingSafeEqual } from "node:crypto";

const GITHUB_SIGNATURE_PREFIX = "sha256=";

export function createGitHubWebhookSignature(
  rawBody: string | Buffer,
  secret: string
) {
  return `${GITHUB_SIGNATURE_PREFIX}${createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex")}`;
}

export function verifyGitHubWebhookSignature({
  rawBody,
  signature,
  secret
}: {
  rawBody: string | Buffer;
  signature: string | undefined;
  secret: string;
}) {
  if (!secret || !signature?.startsWith(GITHUB_SIGNATURE_PREFIX)) {
    return false;
  }

  const expectedSignature = createGitHubWebhookSignature(rawBody, secret);
  const signatureBuffer = Buffer.from(signature);
  const expectedSignatureBuffer = Buffer.from(expectedSignature);

  if (signatureBuffer.length !== expectedSignatureBuffer.length) {
    return false;
  }

  return timingSafeEqual(signatureBuffer, expectedSignatureBuffer);
}

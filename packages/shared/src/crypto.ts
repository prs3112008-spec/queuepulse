export interface StandardWebhookHeaders {
  webhookId: string;
  webhookTimestamp: string;
  webhookSignature: string;
}

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeSecret(secret: string): Uint8Array {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  return fromBase64(raw);
}

async function importHmacKey(secretBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    secretBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

export async function signWebhookPayload(
  secret: string,
  webhookId: string,
  timestamp: string,
  rawBody: Uint8Array
): Promise<string> {
  const prefix = encoder.encode(`${webhookId}.${timestamp}.`);
  const signedContent = new Uint8Array(prefix.length + rawBody.length);
  signedContent.set(prefix, 0);
  signedContent.set(rawBody, prefix.length);

  const key = await importHmacKey(decodeSecret(secret));
  const sigBuffer = await crypto.subtle.sign("HMAC", key, signedContent);
  return `v1,${toBase64(new Uint8Array(sigBuffer))}`;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function verifyWebhookSignature(
  secrets: string[],
  headers: StandardWebhookHeaders,
  rawBody: Uint8Array,
  toleranceSeconds = 300
): Promise<boolean> {
  if (
    !/^\d+$/.test(headers.webhookTimestamp) ||
    !headers.webhookId ||
    !headers.webhookSignature
  ) {
    return false;
  }
  const ts = Number(headers.webhookTimestamp);
  if (!Number.isSafeInteger(ts)) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return false;
  }

  const candidateSigs = headers.webhookSignature
    .trim()
    .split(/\s+/)
    .filter((s) => s.startsWith("v1,"));

  if (candidateSigs.length === 0) return false;

  for (const secret of secrets) {
    const expected = await signWebhookPayload(
      secret,
      headers.webhookId,
      headers.webhookTimestamp,
      rawBody
    );
    const expectedBytes = encoder.encode(expected);

    for (const candidate of candidateSigs) {
      const candidateBytes = encoder.encode(candidate);
      if (timingSafeEqualBytes(expectedBytes, candidateBytes)) {
        return true;
      }
    }
  }

  return false;
}

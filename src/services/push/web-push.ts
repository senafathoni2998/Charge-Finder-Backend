import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";

import { logger } from "../../logger";

/**
 * Sends a message to a browser, also while the app is closed there. It goes through a
 * service of whoever made that browser, which cannot read it.
 *
 * The message is encrypted as in https://www.rfc-editor.org/rfc/rfc8291, and we say who we
 * are as in https://www.rfc-editor.org/rfc/rfc8292.
 */
const ANSWER_WITHIN_MS = 10_000;
const TOKEN_HOURS = 12;
// One message always fits in one record of this size.
const RECORD_BYTES = 4096;

/** What a browser gives out so that it can be sent messages. */
export type PushDevice = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

const SERVICES = [
  /^fcm\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.push\.apple\.com$/,
  /\.notify\.windows\.com$/,
];

/** Whether this address is one of a browser maker, and not of something in our network. */
export const isPushService = (endpoint: string) => {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  return (
    url?.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    SERVICES.some((service) => service.test(url.hostname))
  );
};

const bytes = (text: string) => Buffer.from(text, "base64url");

const keyPair = (privateKey?: string) => {
  const pair = createECDH("prime256v1");
  if (privateKey) pair.setPrivateKey(bytes(privateKey));
  else pair.generateKeys();
  return pair;
};

/** What the page needs to ask a browser for messages from us, and from nobody else. */
export const publicKeyOf = (privateKey: string) =>
  keyPair(privateKey).getPublicKey("base64url");

/** `fixed` is only for the example in the standard. It must be random. */
export const encrypt = (
  message: string,
  { p256dh, auth }: PushDevice["keys"],
  fixed: { sender?: string; salt?: string } = {}
): Buffer => {
  const sender = keyPair(fixed.sender);
  const salt = fixed.salt ? bytes(fixed.salt) : randomBytes(16);
  const [ours, theirs] = [sender.getPublicKey(), bytes(p256dh)];

  const derive = (secret: Buffer, from: Buffer, info: Buffer | string, length: number) =>
    Buffer.from(hkdfSync("sha256", secret, from, info, length));
  const secret = derive(
    sender.computeSecret(theirs),
    bytes(auth),
    Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]),
    32
  );
  const key = derive(secret, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = derive(secret, salt, "Content-Encoding: nonce\0", 12);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_BYTES);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([ours.length]),
    ours,
    // The 2 says that this is the last record.
    cipher.update(Buffer.concat([Buffer.from(message), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
};

/** Who is sending: a signed note for the service at this address, valid for half a day. */
export const identify = (
  endpoint: string,
  { key, contact, now = new Date() }: { key: string; contact: string; now?: Date }
) => {
  const point = keyPair(key).getPublicKey();
  const privateKey = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: key,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
    format: "jwk",
  });
  const note = [
    { typ: "JWT", alg: "ES256" },
    {
      aud: new URL(endpoint).origin,
      exp: Math.floor(now.getTime() / 1000) + TOKEN_HOURS * 3600,
      sub: contact,
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(note), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${note}.${signature.toString("base64url")}, k=${point.toString("base64url")}`;
};

/**
 * Sends one message to one browser. "gone" means that it never gets one again there. Does
 * not throw: whatever it is about has happened anyway.
 */
export const sendTo = async (
  { endpoint, keys }: PushDevice,
  message: string,
  { key, contact, ttlSeconds }: { key: string; contact: string; ttlSeconds: number }
): Promise<"sent" | "gone" | "failed"> => {
  if (!isPushService(endpoint)) return "gone";
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        // Not worth hearing later than this.
        TTL: `${ttlSeconds}`,
        Urgency: "high",
        Authorization: identify(endpoint, { key, contact }),
      },
      body: new Uint8Array(encrypt(message, keys)),
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    });
    if (res.ok) return "sent";
    if (res.status === 404 || res.status === 410) return "gone";
    throw new Error(`status ${res.status}`);
  } catch (err) {
    logger.warn({ err, service: new URL(endpoint).hostname }, "Sending a notification failed");
    return "failed";
  }
};

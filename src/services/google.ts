import { createHash, randomBytes } from "crypto";

import { config } from "../config";

const jwt = require("jsonwebtoken");

const ANSWER_WITHIN_MS = 10_000;
/** How long somebody may take to choose an account there. */
export const BACK_WITHIN_MS = 10 * 60_000;
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

/** What a browser was sent to Google with. Its session keeps this, and nobody else has it. */
export type GoogleErrand = {
  state: string;
  nonce: string;
  verifier: string;
  /** Where in the app they were going. */
  next: string;
  startedAt: number;
};

export type GoogleAccount = {
  /** Never changes, unlike the address. */
  id: string;
  email: string;
  name: string;
  /**
   * Whether Google runs this mailbox, so that it is theirs today. For any other address it
   * only knows that they could read it when they signed up there.
   * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
   */
  isTheirs: boolean;
};

export const canSignInWithGoogle = () => Boolean(config.google.id && config.google.secret);

const unguessable = () => randomBytes(32).toString("base64url");

// Has to be the same, to the letter, as what is registered at Google.
const returnAddress = () => new URL("/api/auth/google/callback", config.apiUrl).href;

/** Where to send somebody, and what to remember until they are back. */
export const googleErrand = (next: string): { errand: GoogleErrand; address: string } => {
  const errand = {
    state: unguessable(),
    nonce: unguessable(),
    verifier: unguessable(),
    next,
    startedAt: Date.now(),
  };
  const address = new URL(config.google.signInUrl);
  address.search = new URLSearchParams({
    client_id: config.google.id ?? "",
    redirect_uri: returnAddress(),
    response_type: "code",
    scope: "openid email profile",
    state: errand.state,
    nonce: errand.nonce,
    code_challenge: createHash("sha256").update(errand.verifier).digest("base64url"),
    code_challenge_method: "S256",
    // Not whoever happens to be signed in there.
    prompt: "select_account",
  }).toString();
  return { errand, address: address.href };
};

/**
 * Asks Google who came back with this code. Null when the address of that account is not
 * proven, and an error when there is no answer that is meant for this errand.
 */
export const whoCameBack = async (
  code: string,
  { nonce, verifier }: GoogleErrand,
): Promise<GoogleAccount | null> => {
  const res = await fetch(config.google.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: config.google.id ?? "",
      client_secret: config.google.secret ?? "",
      redirect_uri: returnAddress(),
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google answers ${res.status} ${answer.error ?? ""}`.trim());

  // This came straight from Google, so who signed it is not in question. For whom it is
  // meant still is.
  const claims = jwt.decode(answer.id_token);
  if (
    !claims ||
    typeof claims.sub !== "string" ||
    !ISSUERS.includes(claims.iss) ||
    claims.aud !== config.google.id ||
    claims.nonce !== nonce ||
    !(claims.exp * 1000 > Date.now())
  ) {
    throw new Error("The answer of Google is not for this errand");
  }

  const { sub, email, email_verified: isProven, name, hd } = claims;
  if (typeof email !== "string" || ![true, "true"].includes(isProven)) return null;
  return {
    id: sub,
    email,
    name: typeof name === "string" ? name.trim() : "",
    isTheirs: /@(gmail|googlemail)\.com$/i.test(email) || Boolean(hd),
  };
};

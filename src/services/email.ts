import { config } from "../config";
import { logger } from "../logger";

const ANSWER_WITHIN_MS = 10_000;

/** Whether this server can send email at all. */
export const canSendEmail = () => Boolean(config.email.key && config.email.from);

/**
 * Sends an email with Resend. Nothing else knows which service it is.
 * https://resend.com/docs/api-reference/emails/send-email
 *
 * Does not throw: whoever asked for the email has had their answer already.
 */
export const sendEmail = async (to: string, subject: string, text: string) => {
  const { url, key, from } = config.email;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    });
    if (res.ok) return;
    const { message = "" } = await res.json().catch(() => ({}));
    // Why, but not whom it was for.
    throw new Error(`${res.status} ${message}`.trim().split(to).join("<recipient>"));
  } catch (err) {
    logger.error({ err }, "Sending an email failed");
  }
};

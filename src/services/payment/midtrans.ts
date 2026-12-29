import { config } from "../../config";

/**
 * Talks to the test mode of Midtrans, the only one that config.ts lets us reach. A real key
 * is refused there, and no card is charged.
 * https://docs.midtrans.com/reference/backend-integration
 */
const ANSWER_WITHIN_MS = 10_000;

/** What Midtrans says about an order. There is more in it than this. */
export type MidtransStatus = {
  status_code?: string;
  status_message?: string;
  transaction_status?: string;
  fraud_status?: string;
  payment_type?: string;
  gross_amount?: string;
};

export const isPaymentOn = () => Boolean(config.midtrans.serverKey);

/** Whether somebody has to pay this at Midtrans, which refuses an order for nothing. */
export const isPayable = (amountIdr: number) => isPaymentOn() && amountIdr > 0;

const ask = async <T>(url: string, body?: object): Promise<T & MidtransStatus> => {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${config.midtrans.serverKey}:`).toString("base64")}`,
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
  });
  const answer = (await res.json().catch(() => null)) as (T & MidtransStatus) | null;
  // Some refusals are only in the body.
  return { ...(answer as T & MidtransStatus), status_code: answer?.status_code ?? `${res.status}` };
};

/** The other addresses are about one order. */
const about = (order: string, what: string) =>
  `${config.midtrans.apiUrl}/v2/${encodeURIComponent(order)}/${what}`;

const refused = ({ status_code, status_message }: MidtransStatus) =>
  new Error(`Midtrans says ${status_code}: ${status_message ?? "nothing more"}`);

/** As Midtrans wants it, whatever the clock of this server is set to. */
const inJakarta = (time: Date) =>
  `${new Date(time.getTime() + 7 * 3_600_000).toISOString().slice(0, 19).replace("T", " ")} +0700`;

/** Opens a page where this order can be paid, and answers its address. */
export const openPage = async (order: {
  id: string;
  amountIdr: number;
  item: { id: string; name: string };
  backTo: string;
  from: Date;
  minutes: number;
}): Promise<string> => {
  const answer = await ask<{ redirect_url?: string }>(
    `${config.midtrans.snapUrl}/snap/v1/transactions`,
    {
      transaction_details: { order_id: order.id, gross_amount: order.amountIdr },
      item_details: [
        {
          id: order.item.id,
          price: order.amountIdr,
          quantity: 1,
          // It takes no more than this.
          name: order.item.name.slice(0, 50),
        },
      ],
      // Nothing with a QR code or an account number. Those of the test mode can also exist for
      // real, and whoever pays one from a real wallet or bank loses that money.
      // https://docs.midtrans.com/docs/testing-payment-on-sandbox
      enabled_payments: ["credit_card"],
      callbacks: { finish: order.backTo },
      expiry: {
        start_time: inJakarta(order.from),
        unit: "minutes",
        duration: order.minutes,
      },
    }
  );
  if (!answer.redirect_url) throw refused(answer);
  return answer.redirect_url;
};

/** How an order is going. Null when nobody has chosen how to pay yet. */
export const askStatus = async (order: string): Promise<MidtransStatus | null> => {
  const answer = await ask<object>(about(order, "status"));
  if (answer.transaction_status) {
    return { ...answer, transaction_status: answer.transaction_status.toLowerCase() };
  }
  if (answer.status_code === "404") return null;
  throw refused(answer);
};

/**
 * Gives all of it back, to where it came from: there is nothing here to choose another
 * place with, such as a balance in the app. Asked again with the same key, it still
 * happens once.
 */
export const refundOrder = async (order: string, key: string, reason: string) => {
  const answer = await ask<object>(about(order, "refund"), { refund_key: key, reason });
  if (answer.status_code !== "200") throw refused(answer);
};

/** Lets go of money that was not taken yet. */
export const cancelOrder = async (order: string) => {
  const answer = await ask<object>(about(order, "cancel"), {});
  if (answer.status_code !== "200") throw refused(answer);
};

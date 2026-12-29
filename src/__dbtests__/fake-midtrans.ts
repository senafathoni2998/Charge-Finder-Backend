import http from "http";
import type { AddressInfo } from "net";

type Order = {
  amount: number;
  status: string;
  method: string;
  fraud?: string;
  /** What it was opened with. */
  request: any;
};

/** Stands in for the test mode of Midtrans: it remembers orders, and who asked what. */
export const createFakeMidtrans = () => {
  const orders = new Map<string, Order>();
  let calls: { what: string; order: string; key?: string; body?: any }[] = [];
  let refuse: number | null = null;
  let delay = 0;

  const answerFor = (id: string, order: Order) => ({
    status_code: ["settlement", "capture"].includes(order.status) ? "200" : "201",
    order_id: id,
    transaction_status: order.status,
    fraud_status: order.fraud ?? "accept",
    payment_type: order.method,
    gross_amount: `${order.amount}.00`,
    currency: "IDR",
  });

  const reply = (path: string, body: any): [number, unknown] => {
    if (refuse) return [refuse, { status_code: String(refuse), status_message: "Sorry" }];
    if (path === "/snap/v1/transactions") {
      const id = body.transaction_details.order_id;
      // Nothing is known about an order before somebody chooses how to pay.
      orders.set(id, {
        amount: body.transaction_details.gross_amount,
        status: "",
        method: "",
        request: body,
      });
      return [201, { token: "t", redirect_url: `https://pay.example.test/${id}` }];
    }
    const [, , id, what] = path.split("/");
    const order = orders.get(id);
    if (!order?.status) return [404, { status_code: "404", status_message: "Not found" }];
    if (what === "refund") {
      if (order.status !== "settlement") return [200, { status_code: "412" }];
      order.status = "refund";
    }
    if (what === "cancel") {
      if (order.status !== "capture") return [200, { status_code: "412" }];
      order.status = "cancel";
    }
    return [200, { ...answerFor(id, order), ...(what !== "status" && { status_code: "200" }) }];
  };

  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (part) => (text += part));
    req.on("end", () => {
      const body = text ? JSON.parse(text) : undefined;
      const path = req.url as string;
      const [, version, id, what] = path.split("/");
      calls.push({
        what: version === "snap" ? "open" : what,
        order: body?.transaction_details?.order_id ?? id,
        key: req.headers.authorization,
        body,
      });
      const [status, answer] = reply(path, body);
      setTimeout(() => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(answer));
      }, delay);
    });
  });

  return {
    start: async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
    reset: () => {
      orders.clear();
      calls = [];
      refuse = null;
      delay = 0;
    },
    /** Every answer from now on takes this long, in milliseconds. */
    delay: (ms: number) => {
      delay = ms;
    },
    /** Somebody does something on the page of Midtrans. */
    set: (id: string, change: Partial<Order>) => {
      const order = orders.get(id);
      if (!order) throw new Error(`No order ${id}`);
      Object.assign(order, { method: "credit_card", ...change });
    },
    order: (id: string) => orders.get(id),
    calls: (what?: string) => calls.filter((call) => !what || call.what === what),
    /** Every answer from now on is this error. */
    refuse: (status: number | null) => {
      refuse = status;
    },
  };
};

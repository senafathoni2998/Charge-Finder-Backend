import { Request, Response, NextFunction } from "express";

import { checkPayment, paymentOfOrder } from "../services/payment/payments";

/**
 * Midtrans says that something happened to an order
 *
 * @purpose So that a ticket is paid as soon as the money is in
 * @authentication None: anybody can send this. It only makes us ask Midtrans, whose
 *   answer is what counts
 * @body order_id
 * @returns 200 for whatever needs no second try. Otherwise 503, and then it is sent again
 */
const midtransNotification = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const payment = paymentOfOrder(req.body?.order_id);
  try {
    if (payment) await checkPayment(payment, { atOnce: true });
  } catch (err) {
    return next(err);
  }
  res.status(200).json({ message: "Received." });
};

export { midtransNotification };

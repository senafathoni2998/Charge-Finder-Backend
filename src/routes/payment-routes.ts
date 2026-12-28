import express from "express";

const router = express.Router();

const paymentControllers = require("../controllers/payment-controllers");

// Called by Midtrans, so there is nobody to sign in.
router.post("/midtrans", paymentControllers.midtransNotification);

module.exports = router;

import { createHmac, timingSafeEqual } from "node:crypto";
import { getDatabase } from "@/lib/mongodb";

export async function POST(request: Request) {
  const secret = process.env.CASHFREE_SECRET_KEY;
  const signature = request.headers.get("x-webhook-signature");
  const timestamp = request.headers.get("x-webhook-timestamp");
  if (!secret || !signature || !timestamp) {
    return Response.json({ error: "Invalid webhook." }, { status: 400 });
  }

  const rawBody = await request.text();
  const expected = createHmac("sha256", secret)
    .update(timestamp + rawBody)
    .digest("base64");
  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);
  if (
    expectedBuffer.length !== signatureBuffer.length ||
    !timingSafeEqual(expectedBuffer, signatureBuffer)
  ) {
    return Response.json({ error: "Invalid signature." }, { status: 401 });
  }

  try {
    const event = JSON.parse(rawBody);
    const orderId = event?.data?.order?.order_id;
    const paymentStatus = event?.data?.payment?.payment_status;
    if (typeof orderId !== "string" || !/^aro_[a-f0-9]{32}$/.test(orderId)) {
      return Response.json({ received: true });
    }

    const registrations = (await getDatabase()).collection("registrations");
    const registration = await registrations.findOne({ cashfreeOrderId: orderId });
    if (!registration) return Response.json({ received: true });

    const paidAmount = Number(event?.data?.payment?.payment_amount);
    const paidCurrency = event?.data?.payment?.payment_currency;
    if (
      paymentStatus === "SUCCESS" &&
      paidAmount === registration.amount &&
      paidCurrency === registration.currency
    ) {
      await registrations.updateOne(
        { cashfreeOrderId: orderId, paymentStatus: { $ne: "PAID" } },
        { $set: { paymentStatus: "PAID", paidAt: new Date(), updatedAt: new Date() } },
      );
    } else if (paymentStatus === "FAILED" || paymentStatus === "USER_DROPPED") {
      await registrations.updateOne(
        { cashfreeOrderId: orderId, paymentStatus: "PENDING" },
        { $set: { paymentStatus: paymentStatus, updatedAt: new Date() } },
      );
    }
    return Response.json({ received: true });
  } catch (error) {
    console.error("Cashfree webhook processing failed", error);
    return Response.json({ error: "Webhook processing failed." }, { status: 500 });
  }
}

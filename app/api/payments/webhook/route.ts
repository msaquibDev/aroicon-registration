import { createHmac, timingSafeEqual } from "node:crypto";
import { getDatabase } from "@/lib/mongodb";
import { sendPaymentStatusEmailOnce } from "@/lib/zeptomail";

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
      const result = await registrations.updateOne(
        { cashfreeOrderId: orderId, paymentStatus: { $ne: "PAID" } },
        {
          $set: {
            paymentStatus: "PAID",
            paidAt: new Date(),
            latestCashfreePaymentId: String(event?.data?.payment?.cf_payment_id ?? ""),
            updatedAt: new Date(),
          },
        },
      );
      if (result.modifiedCount > 0) {
        await sendPaymentStatusEmailOnce(
          registrations,
          orderId,
          "PAID",
          process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin,
          String(event?.data?.payment?.cf_payment_id ?? ""),
        );
      }
    } else if (paymentStatus === "FAILED" || paymentStatus === "USER_DROPPED") {
      const paymentId = String(event?.data?.payment?.cf_payment_id ?? "");
      const result = await registrations.updateOne(
        { cashfreeOrderId: orderId, paymentStatus: { $ne: "PAID" } },
        {
          $set: {
            paymentStatus: "FAILED",
            latestCashfreePaymentId: paymentId,
            updatedAt: new Date(),
          },
        },
      );
      if (result.modifiedCount > 0) {
        await sendPaymentStatusEmailOnce(
          registrations,
          orderId,
          "FAILED",
          process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin,
          paymentId,
        );
      }
    } else if (paymentStatus === "PENDING") {
      await sendPaymentStatusEmailOnce(
        registrations,
        orderId,
        "PENDING",
        process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin,
        String(event?.data?.payment?.cf_payment_id ?? ""),
      );
    }
    return Response.json({ received: true });
  } catch (error) {
    console.error("Cashfree webhook processing failed", error);
    return Response.json({ error: "Webhook processing failed." }, { status: 500 });
  }
}

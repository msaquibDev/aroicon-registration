import { cashfreeConfig, cashfreeHeaders, getAppUrl } from "@/lib/cashfree";
import { getDatabase } from "@/lib/mongodb";
import { sendPaymentStatusEmailOnce } from "@/lib/zeptomail";

export async function GET(request: Request) {
  const orderId = new URL(request.url).searchParams.get("order_id");
  if (!orderId || !/^aro_[a-f0-9]{32}$/.test(orderId)) {
    return Response.json({ error: "Invalid order." }, { status: 400 });
  }

  try {
    const registrations = (await getDatabase()).collection("registrations");
    const registration = await registrations.findOne({ cashfreeOrderId: orderId });
    if (!registration) return Response.json({ error: "Order not found." }, { status: 404 });

    const config = cashfreeConfig();
    const response = await fetch(`${config.baseUrl}/orders/${encodeURIComponent(orderId)}`, {
      headers: cashfreeHeaders(),
      cache: "no-store",
    });
    const gatewayOrder = await response.json();
    if (!response.ok) {
      console.error("Cashfree status lookup failed", gatewayOrder);
      return Response.json({ error: "Could not verify payment yet." }, { status: 502 });
    }

    const paymentsResponse = await fetch(
      `${config.baseUrl}/orders/${encodeURIComponent(orderId)}/payments`,
      { headers: cashfreeHeaders(), cache: "no-store" },
    );
    const payments = paymentsResponse.ok ? await paymentsResponse.json() : [];
    if (!paymentsResponse.ok) {
      console.error("Cashfree payment attempts lookup failed", payments);
      return Response.json({ error: "Could not verify payment yet." }, { status: 502 });
    }
    const latestPayment = Array.isArray(payments)
      ? [...payments].sort((a, b) => {
          const aTime = Date.parse(a.payment_time || a.payment_completion_time || "") || 0;
          const bTime = Date.parse(b.payment_time || b.payment_completion_time || "") || 0;
          return bTime - aTime;
        })[0]
      : undefined;

    const paid =
      gatewayOrder.order_status === "PAID" &&
      gatewayOrder.order_currency === registration.currency &&
      Number(gatewayOrder.order_amount) === registration.amount;
    const failedStatuses = ["FAILED", "USER_DROPPED", "CANCELLED", "VOID"];
    const paymentStatus = paid
      ? "PAID"
      : gatewayOrder.order_status === "EXPIRED" || failedStatuses.includes(latestPayment?.payment_status)
        ? "FAILED"
        : "PENDING";
    const statusChange = await registrations.updateOne(
      { cashfreeOrderId: orderId, paymentStatus: { $ne: paymentStatus } },
      {
        $set: {
          paymentStatus,
          ...(paid ? { paidAt: new Date() } : {}),
          ...(latestPayment?.cf_payment_id
            ? { latestCashfreePaymentId: String(latestPayment.cf_payment_id) }
            : {}),
          updatedAt: new Date(),
        },
      },
    );
    const paymentAttemptId = latestPayment?.cf_payment_id
      ? String(latestPayment.cf_payment_id)
      : undefined;
    if (statusChange.modifiedCount > 0 || paymentStatus === "PENDING") {
      await sendPaymentStatusEmailOnce(
        registrations,
        orderId,
        paymentStatus,
        getAppUrl(request),
        paymentAttemptId,
      );
    }

    if (!paid) {
      return Response.json({
        status: paymentStatus,
        registrationId: registration.registrationId,
        amount: registration.amount,
        ...(paymentStatus === "FAILED"
          ? { paymentSessionId: registration.cashfreePaymentSessionId, mode: config.mode }
          : {}),
        message:
          paymentStatus === "FAILED"
            ? "Cashfree reports that the payment did not complete. If your account was debited, please wait for the bank reversal or contact registration support before trying again."
            : "Payment is still being processed. Please do not pay again while the status is pending.",
      });
    }
    return Response.json({
      status: "PAID",
      registration: {
        name: `${registration.attendee.title} ${registration.attendee.name}`,
        id: registration.registrationId,
        email: registration.attendee.email,
        mobile: registration.attendee.mobile,
        amount: registration.amount,
        category: registration.attendee.category,
        badgeType: registration.attendee.badgeType,
        companions: registration.attendee.companions,
      },
    });
  } catch (error) {
    console.error("Payment status check failed", error);
    return Response.json({ error: "Could not verify payment yet." }, { status: 500 });
  }
}

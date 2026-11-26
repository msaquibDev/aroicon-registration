import { cashfreeConfig, cashfreeHeaders } from "@/lib/cashfree";
import { getDatabase } from "@/lib/mongodb";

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

    const paid =
      gatewayOrder.order_status === "PAID" &&
      gatewayOrder.order_currency === registration.currency &&
      Number(gatewayOrder.order_amount) === registration.amount;
    const paymentStatus = paid
      ? "PAID"
      : gatewayOrder.order_status === "EXPIRED"
        ? "EXPIRED"
        : "PENDING";
    await registrations.updateOne(
      { cashfreeOrderId: orderId },
      {
        $set: {
          paymentStatus,
          ...(paid ? { paidAt: new Date() } : {}),
          updatedAt: new Date(),
        },
      },
    );

    if (!paid) return Response.json({ status: paymentStatus });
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

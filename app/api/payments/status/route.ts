import { checkIciciTransaction, IciciStatusUnverifiedError } from "@/lib/icici";
import { getDatabase } from "@/lib/mongodb";
import { sendSuccessfulPaymentEmailOnce } from "@/lib/zeptomail";

export async function GET(request: Request) {
  const txnNo = new URL(request.url).searchParams.get("order_id");
  if (!txnNo || !/^[A-Z0-9]{1,20}$/.test(txnNo)) {
    return Response.json({ error: "Invalid transaction reference." }, { status: 400 });
  }

  try {
    const registrations = (await getDatabase()).collection("registrations");
    const registration = await registrations.findOne({ "paymentAttempts.merchantTxnNo": txnNo });
    if (!registration) return Response.json({ error: "Transaction not found." }, { status: 404 });

    const attempt = (registration.paymentAttempts ?? []).find(
      (item: { merchantTxnNo: string }) => item.merchantTxnNo === txnNo,
    );
    if (!attempt) return Response.json({ error: "Transaction not found." }, { status: 404 });

    if (registration.paymentStatus === "PAID" || attempt.paymentStatus === "PAID") {
      await sendSuccessfulPaymentEmailOnce(registrations, txnNo);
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
    }

    if (attempt.paymentStatus === "FAILED" && attempt.callbackReceivedAt) {
      return Response.json({
        status: "FAILED",
        registrationId: registration.registrationId,
        amount: registration.amount,
        merchantTxnNo: txnNo,
        message: "ICICI confirmed that this payment did not complete. If your account was debited, wait for the bank reversal or contact registration support before retrying.",
      });
    }

    let gateway;
    try {
      gateway = await checkIciciTransaction(txnNo);
    } catch (error) {
      if (!(error instanceof IciciStatusUnverifiedError)) throw error;
      return Response.json({
        status: "PENDING",
        registrationId: registration.registrationId,
        amount: registration.amount,
        message: "ICICI has not returned a verifiable final status yet. Please wait and check again; do not pay again while this transaction is pending.",
      });
    }
    if (gateway.status === "PAID" && gateway.amount !== registration.amount) {
      console.error("ICICI amount mismatch", { txnNo, expected: registration.amount, received: gateway.amount });
      return Response.json({ error: "Payment amount could not be verified." }, { status: 409 });
    }

    const now = new Date();
    const latest = registration.latestTxnNo === txnNo;
    await registrations.updateOne(
      { _id: registration._id, "paymentAttempts.merchantTxnNo": txnNo },
      {
        $set: {
          "paymentAttempts.$.paymentStatus": gateway.status,
          "paymentAttempts.$.checkedAt": now,
          "paymentAttempts.$.gatewayResponse": gateway.response,
          updatedAt: now,
          ...(latest ? { paymentStatus: gateway.status } : {}),
          ...(latest && gateway.status === "PAID" ? { paidAt: now } : {}),
        },
      },
    );

    if (gateway.status === "PAID") {
      await sendSuccessfulPaymentEmailOnce(registrations, txnNo);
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
    }

    return Response.json({
      status: gateway.status,
      registrationId: registration.registrationId,
      amount: registration.amount,
      ...(gateway.status === "FAILED" && latest ? { merchantTxnNo: txnNo } : {}),
      message:
        gateway.status === "FAILED"
          ? "ICICI confirmed that this payment did not complete. If your account was debited, wait for the bank reversal or contact registration support before retrying."
          : "Payment is still being processed. Please do not pay again while the status is pending.",
    });
  } catch (error) {
    console.error("ICICI payment status check failed", error);
    return Response.json({ error: "Could not verify payment yet." }, { status: 502 });
  }
}

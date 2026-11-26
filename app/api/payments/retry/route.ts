import { checkIciciTransaction, makeIciciTxnNo, getAppUrl, initiateIciciSale } from "@/lib/icici";
import { getDatabase } from "@/lib/mongodb";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const previousTxnNo = String(body?.merchantTxnNo ?? "");
    if (!/^[A-Z0-9]{1,20}$/.test(previousTxnNo)) {
      return Response.json({ error: "Invalid transaction reference." }, { status: 400 });
    }

    const registrations = (await getDatabase()).collection("registrations");
    const registration = await registrations.findOne({ "paymentAttempts.merchantTxnNo": previousTxnNo });
    if (!registration) return Response.json({ error: "Registration not found." }, { status: 404 });
    if (registration.paymentStatus === "PAID") {
      return Response.json({ error: "This registration is already paid." }, { status: 409 });
    }

    const previousAttempt = (registration.paymentAttempts ?? []).find(
      (item: { merchantTxnNo: string }) => item.merchantTxnNo === previousTxnNo,
    );
    if (!previousAttempt) return Response.json({ error: "Payment attempt not found." }, { status: 404 });
    if (!(previousAttempt.paymentStatus === "FAILED" && previousAttempt.callbackReceivedAt)) {
      const verified = await checkIciciTransaction(previousTxnNo);
      await registrations.updateOne(
        { _id: registration._id, "paymentAttempts.merchantTxnNo": previousTxnNo },
        { $set: { "paymentAttempts.$.paymentStatus": verified.status, "paymentAttempts.$.checkedAt": new Date() } },
      );
      if (verified.status !== "FAILED") {
        return Response.json({
          error: verified.status === "PAID"
            ? "ICICI reports this payment as successful. Check its status before trying again."
            : "ICICI still reports this payment as pending. Please wait and check its status again before retrying.",
        }, { status: 409 });
      }
    }

    const merchantTxnNo = makeIciciTxnNo();
    const returnUrl = new URL("/api/payments/icici/return", getAppUrl(request));
    returnUrl.searchParams.set("merchantTxnNo", merchantTxnNo);
    const sale = await initiateIciciSale({
      merchantTxnNo,
      amount: registration.amount,
      email: registration.attendee.email,
      mobile: registration.attendee.mobile,
      customerName: `${registration.attendee.title} ${registration.attendee.name}`
        .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7E]/g, "").slice(0, 45),
      returnUrl: returnUrl.toString(),
    });
    const now = new Date();
    const saved = await registrations.updateOne(
      { _id: registration._id, paymentStatus: { $ne: "PAID" }, latestTxnNo: previousTxnNo },
      {
        $set: { latestTxnNo: merchantTxnNo, paymentStatus: "PENDING", updatedAt: now },
        $push: { paymentAttempts: { merchantTxnNo, paymentStatus: "PENDING", createdAt: now } as never },
      },
    );
    if (saved.modifiedCount !== 1) {
      return Response.json({ error: "Registration payment state changed. Check its status before retrying." }, { status: 409 });
    }
    return Response.json({ orderId: merchantTxnNo, paymentUrl: sale.paymentUrl });
  } catch (error) {
    console.error("ICICI payment retry failed", error);
    return Response.json({ error: "Could not start another payment attempt." }, { status: 502 });
  }
}

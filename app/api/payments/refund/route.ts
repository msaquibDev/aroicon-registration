import { timingSafeEqual } from "node:crypto";
import { iciciConfig, makeIciciTxnNo, withSecureHash } from "@/lib/icici";
import { getDatabase } from "@/lib/mongodb";

function authorized(request: Request) {
  const configured = process.env.ICICI_REFUND_API_TOKEN;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!configured || !supplied) return false;
  const left = Buffer.from(configured);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({ error: "Unauthorized." }, { status: 401 });
  try {
    const body = await request.json();
    const originalTxnNo = String(body?.merchantTxnNo ?? "");
    const amount = Number(body?.amount);
    if (!/^[A-Z0-9]{1,20}$/.test(originalTxnNo) || !Number.isFinite(amount) || amount <= 0) {
      return Response.json({ error: "Provide a transaction reference and a positive refund amount." }, { status: 400 });
    }

    const registrations = (await getDatabase()).collection("registrations");
    const registration = await registrations.findOne({ "paymentAttempts.merchantTxnNo": originalTxnNo });
    if (!registration) return Response.json({ error: "Transaction not found." }, { status: 404 });
    if (registration.paymentStatus !== "PAID") {
      return Response.json({ error: "Only a confirmed paid registration can be refunded." }, { status: 409 });
    }
    const refunded = (registration.refunds ?? []).reduce(
      (sum: number, refund: { amount?: number }) => sum + (Number(refund.amount) || 0), 0,
    );
    const roundedAmount = Math.round(amount * 100) / 100;
    if (roundedAmount > registration.amount - refunded + 0.001) {
      return Response.json({ error: "Refund amount exceeds the remaining paid amount." }, { status: 400 });
    }

    const config = iciciConfig();
    const refundTxnNo = makeIciciTxnNo("R");
    const fields = withSecureHash({
      ...(config.aggregatorId ? { aggregatorID: config.aggregatorId } : {}),
      amount: roundedAmount.toFixed(2),
      merchantId: config.merchantId,
      merchantTxnNo: refundTxnNo,
      originalTxnNo,
      transactionType: "REFUND",
    });
    const now = new Date();
    const reservation = await registrations.updateOne(
      {
        _id: registration._id,
        paymentStatus: "PAID",
        $expr: {
          $lte: [
            { $add: [{ $sum: { $ifNull: ["$refunds.amount", []] } }, roundedAmount] },
            registration.amount,
          ],
        },
      },
      { $push: { refunds: { merchantTxnNo: refundTxnNo, originalTxnNo, amount: roundedAmount, status: "PENDING", createdAt: now } as never } },
    );
    if (reservation.modifiedCount !== 1) {
      return Response.json({ error: "Refund amount exceeds the remaining paid amount." }, { status: 409 });
    }

    const response = await fetch(config.commandUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(Object.entries(fields).map(([key, value]) => [key, String(value)])),
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    const accepted = response.ok && String(result.responseCode) === "000";
    await registrations.updateOne(
      { _id: registration._id, "refunds.merchantTxnNo": refundTxnNo },
      { $set: { "refunds.$.status": accepted ? "PENDING" : "FAILED", "refunds.$.gatewayResponse": result, "refunds.$.updatedAt": new Date() } },
    );
    if (!accepted) {
      console.error("ICICI refund request failed", { refundTxnNo, status: response.status, responseCode: result.responseCode });
      return Response.json({ error: "ICICI did not accept the refund request." }, { status: 502 });
    }
    return Response.json({ status: "PENDING", refundTxnNo, message: "ICICI accepted the refund request. Confirm final settlement with the status API." });
  } catch (error) {
    console.error("ICICI refund request failed", error);
    return Response.json({ error: "Could not submit refund request." }, { status: 502 });
  }
}

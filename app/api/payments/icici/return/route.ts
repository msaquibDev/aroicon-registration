import { NextResponse } from "next/server";
import {
  getAppUrl,
  iciciConfig,
  verifyIciciSecureHash,
  type IciciFields,
} from "@/lib/icici";
import { getDatabase } from "@/lib/mongodb";
import { sendSuccessfulPaymentEmailOnce } from "@/lib/zeptomail";

function getField(fields: IciciFields, name: string) {
  const key = Object.keys(fields).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? String(fields[key] ?? "") : "";
}

async function readCallbackFields(request: Request): Promise<IciciFields> {
  const fields: IciciFields = {};
  if (request.method === "GET") {
    new URL(request.url).searchParams.forEach((value, key) => {
      fields[key] = value;
    });
    return fields;
  }

  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const body = await request.json().catch(() => null);
    return body && typeof body === "object" && !Array.isArray(body) ? body as IciciFields : fields;
  }
  const form = await request.formData().catch(() => null);
  form?.forEach((value, key) => {
    if (typeof value === "string") fields[key] = value;
  });
  return fields;
}

async function applySignedCallback(txnNo: string, fields: IciciFields) {
  if (!txnNo || !verifyIciciSecureHash(fields)) return;

  const config = iciciConfig();
  const callbackTxnNo = getField(fields, "merchantTxnNo");
  const callbackMerchantId = getField(fields, "merchantId");
  if (
    callbackTxnNo !== txnNo ||
    (callbackMerchantId && callbackMerchantId !== config.merchantId)
  ) {
    console.error("ICICI callback identity did not match the pending transaction", {
      hasMerchantTxnNo: Boolean(callbackTxnNo),
      merchantIdMatched: !callbackMerchantId || callbackMerchantId === config.merchantId,
    });
    return;
  }

  const txnStatus = getField(fields, "txnStatus").toUpperCase();
  const txnResponseCode = getField(fields, "txnResponseCode");
  const responseCode = getField(fields, "responseCode");
  const amount = Number(getField(fields, "amount") || getField(fields, "txnAmount"));
  const registrations = (await getDatabase()).collection("registrations");
  const registration = await registrations.findOne({ "paymentAttempts.merchantTxnNo": txnNo });
  if (!registration) return;
  if (!Number.isFinite(amount) || amount !== registration.amount) {
    console.error("ICICI callback amount did not match registration", { txnNo });
    return;
  }

  const success =
    (txnStatus === "SUC" && new Set(["000", "0000"]).has(txnResponseCode)) ||
    (!txnStatus && responseCode === "0000");
  const status = success ? "PAID" : txnStatus === "REJ" || txnStatus === "ERR" ? "FAILED" : "PENDING";
  const latest = registration.latestTxnNo === txnNo;
  const now = new Date();
  await registrations.updateOne(
    { _id: registration._id, "paymentAttempts.merchantTxnNo": txnNo },
    {
      $set: {
        "paymentAttempts.$.paymentStatus": status,
        "paymentAttempts.$.callbackReceivedAt": now,
        "paymentAttempts.$.gatewayResponse": fields,
        updatedAt: now,
        ...(latest && registration.paymentStatus !== "PAID" ? { paymentStatus: status } : {}),
        ...(latest && success ? { paidAt: now } : {}),
      },
    },
  );
  if (success) await sendSuccessfulPaymentEmailOnce(registrations, txnNo);
}

async function redirectToStatus(request: Request) {
  const url = new URL(request.url);
  const fields = await readCallbackFields(request);
  const merchantTxnNo =
    url.searchParams.get("merchantTxnNo") || getField(fields, "merchantTxnNo") || getField(fields, "merchantTxnNO");

  try {
    if (/^[A-Z0-9]{1,20}$/.test(merchantTxnNo)) {
      await applySignedCallback(merchantTxnNo, fields);
    }
  } catch (error) {
    console.error("ICICI callback processing failed", error);
  }

  const destination = new URL("/", getAppUrl(request));
  if (/^[A-Z0-9]{1,20}$/.test(merchantTxnNo)) destination.searchParams.set("order_id", merchantTxnNo);
  else destination.searchParams.set("payment_return", "unverified");
  return NextResponse.redirect(destination, 303);
}

export const GET = redirectToStatus;
export const POST = redirectToStatus;

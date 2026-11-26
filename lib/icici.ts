import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type IciciFields = Record<string, string | number | boolean | null | undefined>;

export class IciciStatusUnverifiedError extends Error {
  constructor() {
    super("ICICI status response signature could not be verified");
    this.name = "IciciStatusUnverifiedError";
  }
}

export function iciciConfig() {
  const merchantId = process.env.ICICI_MERCHANT_ID;
  const secretKey = process.env.ICICI_SECRET_KEY;
  if (!merchantId || !secretKey) {
    throw new Error("ICICI_MERCHANT_ID and ICICI_SECRET_KEY are required");
  }
  const production = process.env.ICICI_ENV === "production";
  const baseUrl = production
    ? "https://pgpay.icicibank.com/pg/api"
    : "https://pgpayuat.icicibank.com/tsp/pg/api";

  return {
    merchantId,
    aggregatorId: process.env.ICICI_AGGREGATOR_ID || undefined,
    secretKey,
    mode: production ? "production" : "uat",
    baseUrl,
    saleUrl: `${baseUrl}/v2/initiateSale`,
    commandUrl: `${baseUrl}/command`,
  } as const;
}

export function makeIciciTxnNo(prefix = "A") {
  return `${prefix}${randomBytes(10).toString("hex").slice(0, 19)}`.toUpperCase();
}

export function makeIciciTimestamp() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}${value.month}${value.day}${value.hour}${value.minute}${value.second}`;
}

export function iciciSecureHash(fields: IciciFields, secret = iciciConfig().secretKey) {
  const plainText = Object.keys(fields)
    .filter((key) => key.toLowerCase() !== "securehash")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => {
      const value = fields[key];
      if (value === null || value === undefined) return "";
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
    })
    .join("");

  return createHmac("sha256", secret).update(plainText, "ascii").digest("hex");
}

export function verifyIciciSecureHash(fields: IciciFields, secret = iciciConfig().secretKey) {
  const received = String(fields.secureHash ?? "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(received)) return false;
  const expected = iciciSecureHash(fields, secret);
  return timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

export function withSecureHash(fields: IciciFields) {
  const payload = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== null),
  ) as Record<string, string | number | boolean>;
  return { ...payload, secureHash: iciciSecureHash(payload) };
}

export function getAppUrl(request: Request) {
  return (process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin).replace(/\/$/, "");
}

export async function initiateIciciSale(input: {
  merchantTxnNo: string;
  amount: number;
  email: string;
  mobile: string;
  customerName: string;
  returnUrl: string;
}) {
  const config = iciciConfig();
  const fields: IciciFields = {
    ...(config.aggregatorId ? { aggregatorID: config.aggregatorId } : {}),
    amount: input.amount.toFixed(2),
    currencyCode: "356",
    customerEmailID: input.email,
    customerMobileNo: input.mobile,
    customerName: input.customerName,
    merchantId: config.merchantId,
    merchantTxnNo: input.merchantTxnNo,
    payType: process.env.ICICI_PAY_TYPE || "0",
    returnURL: input.returnUrl,
    transactionType: "SALE",
    txnDate: makeIciciTimestamp(),
  };

  const response = await fetch(config.saleUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(withSecureHash(fields)),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`ICICI initiateSale returned HTTP ${response.status}`);
  if (result.responseCode !== "R1000") {
    throw new Error(result.responseDescription || "ICICI could not initiate the payment");
  }
  if (!verifyIciciSecureHash(result)) {
    throw new Error("ICICI initiateSale response signature could not be verified");
  }
  if (!result.redirectURI || !result.tranCtx) {
    throw new Error("ICICI did not return the payment redirect details");
  }

  const redirectUrl = new URL(result.redirectURI);
  const allowedRedirectHosts = new Set([
    "pgpayuat.icicibank.com",
    "pgpayuat.icici.bank.in",
    "pgpay.icicibank.com",
  ]);
  if (
    redirectUrl.protocol !== "https:" ||
    !allowedRedirectHosts.has(redirectUrl.hostname) ||
    redirectUrl.username ||
    redirectUrl.password ||
    (redirectUrl.port && redirectUrl.port !== "443")
  ) {
    console.error("ICICI returned an unapproved payment host", {
      hostname: redirectUrl.hostname,
      mode: config.mode,
    });
    throw new Error("ICICI returned an unexpected payment host");
  }
  redirectUrl.searchParams.set("tranCtx", result.tranCtx);
  return { paymentUrl: redirectUrl.toString(), responseCode: result.responseCode };
}

export async function checkIciciTransaction(merchantTxnNo: string) {
  const config = iciciConfig();
  const fields: IciciFields = {
    ...(config.aggregatorId ? { aggregatorID: config.aggregatorId } : {}),
    merchantId: config.merchantId,
    merchantTxnNo,
    originalTxnNo: merchantTxnNo,
    transactionType: "STATUS",
  };
  const response = await fetch(config.commandUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(
      Object.entries(withSecureHash(fields)).map(([key, value]) => [key, String(value)]),
    ),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`ICICI status request returned HTTP ${response.status}`);
  if (!verifyIciciSecureHash(result)) {
    console.error("ICICI status response could not be authenticated", {
      fields: Object.keys(result ?? {}).sort(),
      hasSecureHash: Object.keys(result ?? {}).some((key) => key.toLowerCase() === "securehash"),
      responseCode: result?.responseCode ?? result?.ResponseCode ?? null,
      responseDescription: result?.respDescription ?? result?.responseDescription ?? null,
    });
    throw new IciciStatusUnverifiedError();
  }
  if (!new Set(["000", "0000"]).has(String(result.responseCode))) {
    throw new Error(result.respDescription || "ICICI could not verify the transaction");
  }
  if (result.merchantTxnNo && result.merchantTxnNo !== merchantTxnNo) {
    throw new Error("ICICI status response transaction reference did not match");
  }

  const txnStatus = String(result.txnStatus || "").toUpperCase();
  const txnResponseCode = String(result.txnResponseCode || "");
  const amount = Number(result.amount ?? result.txnAmount);
  if (
    txnStatus === "SUC" &&
    new Set(["000", "0000"]).has(txnResponseCode) &&
    Number.isFinite(amount)
  ) {
    return { status: "PAID" as const, amount, response: result };
  }
  if (txnStatus === "REJ" || txnStatus === "ERR") {
    return { status: "FAILED" as const, amount, response: result };
  }
  return { status: "PENDING" as const, amount, response: result };
}

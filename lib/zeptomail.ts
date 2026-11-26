import { createHash } from "node:crypto";
import type { Collection, Document } from "mongodb";

type EmailStatus = "PENDING" | "PAID" | "FAILED";
type RegistrationDocument = {
  cashfreeOrderId: string;
  registrationId: string;
  amount: number;
  attendee: {
    title: string;
    name: string;
    email: string;
    category: string;
  };
};

function getEmailConfig() {
  const token = process.env.ZEPTO_TOKEN;
  const from = process.env.ZEPTO_FROM;
  const templateKey = process.env.ZEPTO_TEMPLATE_KEY;
  if (!token || !from || !templateKey) return null;

  let endpoint = (process.env.ZEPTO_URL || "https://api.zeptomail.com/v1.1/email")
    .replace(/\/+$/, "");
  if (!endpoint.endsWith("/template")) endpoint += "/template";
  return { token, from, templateKey, endpoint };
}

export async function sendPaymentStatusEmailOnce(
  registrations: Collection<Document>,
  orderId: string,
  status: EmailStatus,
  appUrl: string,
  attemptId?: string,
) {
  const config = getEmailConfig();
  if (!config) {
    console.warn("ZeptoMail email skipped: configure ZEPTO_TOKEN, ZEPTO_FROM, and ZEPTO_TEMPLATE_KEY.");
    return;
  }

  const registration = await registrations.findOne({ cashfreeOrderId: orderId }) as RegistrationDocument | null;
  if (!registration) return;
  const attemptKey = createHash("sha256")
    .update(attemptId || orderId)
    .digest("hex")
    .slice(0, 16);
  const notificationPath = `emailNotifications.${status.toLowerCase()}_${attemptKey}`;
  const claim = await registrations.updateOne(
    { cashfreeOrderId: orderId, [notificationPath]: { $ne: true } },
    { $set: { [notificationPath]: true } },
  );
  if (claim.modifiedCount === 0) return;

  const attendeeName = `${registration.attendee.title} ${registration.attendee.name}`;
  const content = {
    name: attendeeName,
    registration_id: registration.registrationId,
    cashfree_order_id: orderId,
    category: registration.attendee.category,
    amount: `₹${registration.amount.toLocaleString("en-IN")}`,
    event_name: "AROICON 2026",
    event_date: "3–6 December 2026",
    event_location: "Hyderabad, India",
    support_email: "registration@aroicon2026.com",
    is_success: status === "PAID",
    is_pending: status === "PENDING",
    is_failed: status === "FAILED",
    show_retry: status === "FAILED",
    action_url: `${appUrl}/`,
  };

  try {
    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Zoho-enczapikey ${config.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        template_key: config.templateKey,
        client_reference: `${orderId}-${status}-${attemptKey}`,
        from: { address: config.from, name: "AROICON 2026 Registration" },
        to: [{ email_address: { address: registration.attendee.email, name: attendeeName } }],
        merge_info: content,
      }),
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!response.ok) {
      await registrations.updateOne(
        { cashfreeOrderId: orderId },
        { $unset: { [notificationPath]: "" } },
      );
      console.error(`ZeptoMail request failed with HTTP ${response.status}.`);
    }
  } catch (error) {
    await registrations.updateOne(
      { cashfreeOrderId: orderId },
      { $unset: { [notificationPath]: "" } },
    );
    console.error("ZeptoMail request failed.", error);
  }
}

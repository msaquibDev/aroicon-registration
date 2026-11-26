import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cashfreeConfig, cashfreeHeaders, getAppUrl } from "@/lib/cashfree";
import { getDatabase } from "@/lib/mongodb";
import { sendPaymentStatusEmailOnce } from "@/lib/zeptomail";

const registrationSchema = z
  .object({
    title: z.string().min(1).max(12),
    name: z.string().trim().min(3).max(120),
    mci: z.string().trim().min(2).max(60),
    joint: z.enum(["Yes", "No"]),
    institute: z.string().trim().min(2).max(180),
    badge: z.enum(["Delegate", "Faculty", "Committee"]),
    passing: z.string().regex(/^\d{4}$/),
    designation: z.string().trim().min(2).max(120),
    city: z.string().trim().min(2).max(120),
    address: z.string().trim().min(8).max(500),
    mobile: z.string().regex(/^[6-9]\d{9}$/),
    email: z.string().email().max(254),
    accompanying: z.enum(["Yes", "No"]),
    companions: z.string().optional(),
    companionNames: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
    category: z.enum(["member", "nonMember", "student"]),
    terms: z.literal(true),
  })
  .superRefine((value, context) => {
    if (value.accompanying === "Yes") {
      const count = Number(value.companions);
      if (!Number.isInteger(count) || count < 1 || count > 10) {
        context.addIssue({ code: "custom", path: ["companions"], message: "Invalid companion count" });
      } else if ((value.companionNames?.length ?? 0) < count) {
        context.addIssue({ code: "custom", path: ["companionNames"], message: "Enter every companion name" });
      }
    }
  });

const price = { member: 11600, nonMember: 13350, student: 7800 } as const;

export async function POST(request: Request) {
  try {
    const input = registrationSchema.safeParse(await request.json());
    if (!input.success) {
      return Response.json({ error: "Please check the registration details." }, { status: 400 });
    }

    const value = input.data;
    const amount =
      price[value.category] +
      (value.joint === "Yes" ? 2400 : 0) +
      (value.accompanying === "Yes" ? Number(value.companions) * 8700 : 0);
    const registrationId = `ARO26-${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    const orderId = `aro_${randomUUID().replaceAll("-", "")}`;
    const categoryName = {
      member: "AROI Member",
      nonMember: "AROI Non Member",
      student: "PG Students",
    }[value.category];
    const now = new Date();

    const database = await getDatabase();
    const registrations = database.collection("registrations");
    await registrations.insertOne({
      registrationId,
      cashfreeOrderId: orderId,
      attendee: {
        title: value.title,
        name: value.name,
        mci: value.mci,
        joint: value.joint,
        institute: value.institute,
        badgeType: value.badge,
        passing: value.passing,
        designation: value.designation,
        city: value.city,
        address: value.address,
        mobile: value.mobile,
        email: value.email.toLowerCase(),
        category: categoryName,
        companions:
          value.accompanying === "Yes"
            ? value.companionNames?.slice(0, Number(value.companions)) ?? []
            : [],
      },
      amount,
      currency: "INR",
      paymentStatus: "PENDING",
      createdAt: now,
      updatedAt: now,
    });

    const config = cashfreeConfig();
    const cashfreeResponse = await fetch(`${config.baseUrl}/orders`, {
      method: "POST",
      headers: { ...cashfreeHeaders(), "x-idempotency-key": orderId },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: amount,
        order_currency: "INR",
        customer_details: {
          customer_id: registrationId,
          customer_name: `${value.title} ${value.name}`,
          customer_email: value.email,
          customer_phone: value.mobile,
        },
        order_meta: {
          return_url: `${getAppUrl(request)}/?order_id={order_id}`,
        },
        order_note: "AROICON 2026 registration",
      }),
      cache: "no-store",
    });
    const gatewayOrder = await cashfreeResponse.json();
    if (!cashfreeResponse.ok || !gatewayOrder.payment_session_id) {
      await registrations.updateOne(
        { cashfreeOrderId: orderId },
        { $set: { paymentStatus: "INITIATION_FAILED", updatedAt: new Date() } },
      );
      await sendPaymentStatusEmailOnce(registrations, orderId, "FAILED", getAppUrl(request));
      console.error("Cashfree order creation failed", gatewayOrder);
      return Response.json({ error: "Could not start payment. Please try again." }, { status: 502 });
    }

    await registrations.updateOne(
      { cashfreeOrderId: orderId },
      { $set: { cashfreePaymentSessionId: gatewayOrder.payment_session_id, updatedAt: new Date() } },
    );

    await sendPaymentStatusEmailOnce(registrations, orderId, "PENDING", getAppUrl(request));

    return Response.json({
      orderId,
      registrationId,
      amount,
      paymentSessionId: gatewayOrder.payment_session_id,
      mode: config.mode,
    });
  } catch (error) {
    console.error("Payment order setup failed", error);
    return Response.json({ error: "Payment setup is unavailable. Check server configuration." }, { status: 500 });
  }
}

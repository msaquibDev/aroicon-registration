import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getAppUrl, initiateIciciSale, makeIciciTxnNo } from "@/lib/icici";
import { getDatabase } from "@/lib/mongodb";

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
    const merchantTxnNo = makeIciciTxnNo();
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
      latestTxnNo: merchantTxnNo,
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
      paymentAttempts: [{ merchantTxnNo, paymentStatus: "PENDING", createdAt: now }],
      createdAt: now,
      updatedAt: now,
    });

    try {
      const returnUrl = new URL("/api/payments/icici/return", getAppUrl(request));
      returnUrl.searchParams.set("merchantTxnNo", merchantTxnNo);
      const sale = await initiateIciciSale({
        merchantTxnNo,
        amount,
        email: value.email.toLowerCase(),
        mobile: value.mobile,
        customerName: `${value.title} ${value.name}`
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^\x20-\x7E]/g, "")
          .slice(0, 45),
        returnUrl: returnUrl.toString(),
      });
      await registrations.updateOne(
        { latestTxnNo: merchantTxnNo },
        { $set: { "paymentAttempts.0.initiatedAt": new Date(), updatedAt: new Date() } },
      );
      return Response.json({
        orderId: merchantTxnNo,
        registrationId,
        amount,
        paymentUrl: sale.paymentUrl,
      });
    } catch (error) {
      await registrations.updateOne(
        { latestTxnNo: merchantTxnNo },
        {
          $set: {
            paymentStatus: "FAILED",
            "paymentAttempts.0.paymentStatus": "FAILED",
            "paymentAttempts.0.updatedAt": new Date(),
            updatedAt: new Date(),
          },
        },
      );
      console.error("ICICI sale initiation failed", error);
      return Response.json({ error: "Could not start ICICI payment. Please try again." }, { status: 502 });
    }
  } catch (error) {
    console.error("Payment setup failed", error);
    return Response.json({ error: "Payment setup is unavailable. Check server configuration." }, { status: 500 });
  }
}

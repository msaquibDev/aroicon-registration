This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

## Payments and database

Copy `.env.example` to `.env.local` and set your MongoDB connection string and ICICI merchant ID / HMAC secret. Keep all gateway credentials server-side. Start with `ICICI_ENV=uat`; set it to `production` only after ICICI provides live credentials and confirms the live endpoint. Set `NEXT_PUBLIC_APP_URL` to the public HTTPS site URL when deploying so ICICI can return users to the registration page. Set `ICICI_AGGREGATOR_ID` only if ICICI has issued one.

After ICICI enables your merchant account, register `https://<your-domain>/api/payments/icici/return` as the return URL. The browser return is not treated as proof of payment: the app checks each transaction directly with ICICI before showing a registration confirmation. Pending transactions remain pending and cannot be retried until ICICI confirms failure. Only confirmed successful payments send the ZeptoMail template email.

Refunds use `POST /api/payments/refund` with `Authorization: Bearer <ICICI_REFUND_API_TOKEN>` and JSON `{ "merchantTxnNo": "<original sale transaction>", "amount": 100.00 }`. This endpoint is protected and submits a refund request; its response remains pending until final status is confirmed with ICICI. Never expose the refund token in browser code.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

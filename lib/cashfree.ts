export function cashfreeConfig() {
  const appId = process.env.CASHFREE_APP_ID;
  const secretKey = process.env.CASHFREE_SECRET_KEY;
  if (!appId || !secretKey) {
    throw new Error("Cashfree credentials are not configured");
  }

  const production = process.env.CASHFREE_ENV === "production";
  return {
    appId,
    secretKey,
    mode: production ? "production" : "sandbox",
    baseUrl: production
      ? "https://api.cashfree.com/pg"
      : "https://sandbox.cashfree.com/pg",
  } as const;
}

export function cashfreeHeaders() {
  const config = cashfreeConfig();
  return {
    "Content-Type": "application/json",
    "x-api-version": process.env.CASHFREE_API_VERSION || "2025-01-01",
    "x-client-id": config.appId,
    "x-client-secret": config.secretKey,
  };
}

export function getAppUrl(request: Request) {
  const configuredUrl = process.env.NEXT_PUBLIC_APP_URL;
  return (configuredUrl || new URL(request.url).origin).replace(/\/$/, "");
}

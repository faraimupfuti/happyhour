import "dotenv/config";

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) {
    // Don't crash at import time in dev tooling (e.g. prisma generate);
    // routes that need it will fail loudly instead.
    console.warn(`[env] Missing required env var: ${name}`);
    return "";
  }
  return v;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: parseInt(process.env.PORT ?? "4000", 10),
  databaseUrl: required("DATABASE_URL"),
  jwtSecret: required("JWT_SECRET", "dev-only-insecure-secret"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",

  // Blockchain / escrow
  chainRpcUrl: process.env.CHAIN_RPC_URL ?? "",       // e.g. Base or Polygon RPC
  chainId: parseInt(process.env.CHAIN_ID ?? "8453", 10), // default: Base mainnet
  usdcContractAddress: process.env.USDC_CONTRACT_ADDRESS ?? "",
  escrowContractAddress: process.env.ESCROW_CONTRACT_ADDRESS ?? "",
  escrowOperatorPrivateKey: process.env.ESCROW_OPERATOR_PRIVATE_KEY ?? "",
  platformFeeRecipient: process.env.PLATFORM_FEE_RECIPIENT ?? "",
  platformFeeBps: parseInt(process.env.PLATFORM_FEE_BPS ?? "1000", 10), // 10%
  autoReleaseDays: parseInt(process.env.AUTO_RELEASE_DAYS ?? "7", 10),
  paymentWindowMinutes: parseInt(process.env.PAYMENT_WINDOW_MINUTES ?? "30", 10),

  // Optional card payments fallback
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
};

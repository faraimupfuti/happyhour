import { app } from "./app";
import { env } from "./config/env";
import { startAutoReleaseScheduler } from "./services/autoRelease.job";

app.listen(env.port, () => {
  console.log(`[server] listening on port ${env.port} (${env.nodeEnv})`);

  // Only run the auto-release sweep in the web process if you are NOT
  // running it as a separate Render worker (see render.yaml). Running it
  // in both places is harmless (idempotent), just slightly redundant.
  if (env.escrowOperatorPrivateKey && env.chainRpcUrl) {
    startAutoReleaseScheduler();
  } else {
    console.warn("[server] escrow chain env vars not set — auto-release scheduler disabled");
  }
});

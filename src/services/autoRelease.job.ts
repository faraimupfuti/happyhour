import { prisma } from "../lib/prisma";
import { releaseEscrow } from "./escrow.service";

/**
 * Buyers have a window (AUTO_RELEASE_DAYS after delivery) to raise a
 * dispute. Past that, funds auto-release to the vendor. This also mirrors
 * the on-chain contract's own `autoReleaseAt` permissionless release, so
 * even if this job doesn't run, anyone (including the vendor) can call
 * `release()` on-chain once the timestamp passes.
 */
export async function runAutoReleaseSweep() {
  const dueOrders = await prisma.order.findMany({
    where: {
      status: "DELIVERED",
      escrowStatus: "FUNDED",
      autoReleaseAt: { lte: new Date() },
    },
  });

  for (const order of dueOrders) {
    try {
      const txHash = await releaseEscrow(order.id);
      await prisma.order.update({
        where: { id: order.id },
        data: { escrowStatus: "RELEASED", status: "COMPLETED", escrowTxHashRelease: txHash, completedAt: new Date() },
      });
      console.log(`[auto-release] released order ${order.id} (${txHash})`);
    } catch (err) {
      console.error(`[auto-release] failed for order ${order.id}`, err);
    }
  }
}

export function startAutoReleaseScheduler(intervalMs = 60 * 60 * 1000) {
  runAutoReleaseSweep().catch(console.error);
  setInterval(() => runAutoReleaseSweep().catch(console.error), intervalMs);
}

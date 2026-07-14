/**
 * Standalone worker: listens for on-chain escrow events and syncs order
 * state in Postgres. Run this as a separate Render background worker
 * (see render.yaml) so it survives independently of the web dyno.
 */
import { ethers } from "ethers";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { fromUsdcUnits } from "./escrow.service";

const ESCROW_ABI = [
  "event Funded(bytes32 indexed orderId, address indexed buyer, address indexed vendor, uint256 amount, uint64 autoReleaseAt)",
  "event Released(bytes32 indexed orderId, address indexed vendor, uint256 vendorAmount, uint256 feeAmount)",
  "event Refunded(bytes32 indexed orderId, address indexed buyer, uint256 amount)",
];

async function findOrderByOnChainId(onChainId: string) {
  // We store the derived on-chain id on the order when we compute it, so we
  // can look it up directly instead of recomputing keccak256 for every row.
  return prisma.order.findFirst({ where: { escrowOrderIdOnChain: onChainId } });
}

async function main() {
  if (!env.chainRpcUrl || !env.escrowContractAddress) {
    console.error("CHAIN_RPC_URL / ESCROW_CONTRACT_ADDRESS not configured; listener exiting.");
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(env.chainRpcUrl, env.chainId);
  const contract = new ethers.Contract(env.escrowContractAddress, ESCROW_ABI, provider);

  console.log(`[escrow-listener] watching ${env.escrowContractAddress} on chain ${env.chainId}`);

  contract.on("Funded", async (orderId, buyer, vendor, amount, autoReleaseAt, event) => {
    try {
      const order = await findOrderByOnChainId(orderId);
      if (!order) return console.warn(`[Funded] no local order for on-chain id ${orderId}`);

      await prisma.$transaction([
        prisma.order.update({
          where: { id: order.id },
          data: {
            escrowStatus: "FUNDED",
            status: "PAID_IN_ESCROW",
            escrowTxHashFund: event.log.transactionHash,
            autoReleaseAt: new Date(Number(autoReleaseAt) * 1000),
          },
        }),
        prisma.payment.updateMany({
          where: { orderId: order.id },
          data: {
            status: "CONFIRMED",
            txHash: event.log.transactionHash,
            fromAddress: buyer,
            toAddress: vendor,
            confirmedAt: new Date(),
          },
        }),
      ]);
      console.log(`[Funded] order ${order.id} funded with ${fromUsdcUnits(amount)} USDC`);
    } catch (err) {
      console.error("[Funded handler] error", err);
    }
  });

  contract.on("Released", async (orderId, vendor, vendorAmount, feeAmount, event) => {
    try {
      const order = await findOrderByOnChainId(orderId);
      if (!order) return;
      await prisma.order.update({
        where: { id: order.id },
        data: {
          escrowStatus: "RELEASED",
          status: "COMPLETED",
          escrowTxHashRelease: event.log.transactionHash,
          completedAt: new Date(),
        },
      });
      console.log(`[Released] order ${order.id}: ${fromUsdcUnits(vendorAmount)} USDC to vendor`);
    } catch (err) {
      console.error("[Released handler] error", err);
    }
  });

  contract.on("Refunded", async (orderId, buyer, amount, event) => {
    try {
      const order = await findOrderByOnChainId(orderId);
      if (!order) return;
      await prisma.order.update({
        where: { id: order.id },
        data: {
          escrowStatus: "REFUNDED",
          status: "REFUNDED",
          escrowTxHashRelease: event.log.transactionHash,
        },
      });
      console.log(`[Refunded] order ${order.id}: ${fromUsdcUnits(amount)} USDC to buyer`);
    } catch (err) {
      console.error("[Refunded handler] error", err);
    }
  });

  // Keep the process alive; ethers v6 WebSocket/HTTP polling providers
  // manage their own internal loop once .on() is registered.
  process.on("SIGTERM", () => process.exit(0));
}

main().catch((err) => {
  console.error("[escrow-listener] fatal", err);
  process.exit(1);
});

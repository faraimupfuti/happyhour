import { Router } from "express";
import { randomUUID } from "crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, requireRole, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";
import { env } from "../config/env";
import { toOnChainOrderId, buildFundCalldata } from "../services/escrow.service";

const router = Router();
router.use(requireAuth);

/**
 * Checkout: takes the buyer's whole cart, splits it into one Order per
 * vendor (each gets its own escrow entry on-chain), and returns the
 * calldata the buyer's wallet needs to sign per order to fund escrow.
 */
router.post("/checkout", async (req: AuthedRequest, res) => {
  const schema = z.object({ addressId: z.string().uuid().optional() });
  const { addressId } = schema.parse(req.body);

  const cartItems = await prisma.cartItem.findMany({
    where: { userId: req.user!.userId },
    include: { product: { include: { vendor: true } } },
  });
  if (cartItems.length === 0) throw new AppError("Cart is empty", 400);

  for (const item of cartItems) {
    if (item.quantity > item.product.stock) {
      throw new AppError(`Insufficient stock for "${item.product.title}"`, 409);
    }
    if (!item.product.vendor.payoutWallet) {
      throw new AppError(`Vendor "${item.product.vendor.storeName}" has not set a payout wallet yet`, 422);
    }
  }

  const byVendor = new Map<string, typeof cartItems>();
  for (const item of cartItems) {
    const list = byVendor.get(item.product.vendorId) ?? [];
    list.push(item);
    byVendor.set(item.product.vendorId, list);
  }

  const cartGroupId = randomUUID();
  const paymentWindow = new Date(Date.now() + env.paymentWindowMinutes * 60 * 1000);
  const createdOrders = [];

  for (const [vendorId, items] of byVendor) {
    const vendor = items[0].product.vendor;
    const subtotal = items.reduce((sum, i) => sum + Number(i.product.priceUsdc) * i.quantity, 0);
    const platformFee = Math.round(subtotal * (vendor.commissionPct / 100) * 1e6) / 1e6;
    const total = subtotal; // fee is deducted from the vendor's share at release, not added to buyer's total

    const order = await prisma.order.create({
      data: {
        cartGroupId,
        buyerId: req.user!.userId,
        vendorId,
        addressId,
        subtotalUsdc: subtotal,
        platformFeeUsdc: platformFee,
        totalUsdc: total,
        paymentMethod: "USDC_ONCHAIN",
        items: {
          create: items.map((i) => ({
            productId: i.productId,
            vendorId,
            title: i.product.title,
            priceUsdc: i.product.priceUsdc,
            quantity: i.quantity,
          })),
        },
        payment: {
          create: {
            method: "USDC_ONCHAIN",
            amountUsdc: total,
            chain: env.chainId === 8453 ? "base" : env.chainId === 137 ? "polygon" : "ethereum",
            toAddress: env.escrowContractAddress,
            expiresAt: paymentWindow,
          },
        },
      },
      include: { items: true, payment: true },
    });

    await prisma.order.update({
      where: { id: order.id },
      data: { escrowOrderIdOnChain: toOnChainOrderId(order.id) },
    });

    createdOrders.push({
      order,
      fundCalldata: buildFundCalldata({
        internalOrderId: order.id,
        vendorWallet: vendor.payoutWallet!,
        amountUsdc: total,
        autoReleaseAt: new Date(Date.now() + env.autoReleaseDays * 24 * 60 * 60 * 1000), // placeholder; recalculated properly on delivery
      }),
    });
  }

  await prisma.cartItem.deleteMany({ where: { userId: req.user!.userId } });

  res.status(201).json({
    cartGroupId,
    orders: createdOrders,
    usdcContract: env.usdcContractAddress,
    escrowContract: env.escrowContractAddress,
    note: "Have the buyer's wallet first call USDC.approve(escrowContract, amount), then send each fundCalldata transaction.",
  });
});

router.get("/", async (req: AuthedRequest, res) => {
  const isVendor = req.user!.role === "VENDOR";
  const where = isVendor
    ? { vendor: { userId: req.user!.userId } }
    : { buyerId: req.user!.userId };

  const orders = await prisma.order.findMany({
    where,
    include: { items: true, payment: true, vendor: { select: { storeName: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json(orders);
});

router.get("/:id", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({
    where: { id: req.params.id },
    include: { items: true, payment: true, dispute: true, vendor: true, address: true },
  });
  if (!order) throw new AppError("Order not found", 404);
  const isOwner = order.buyerId === req.user!.userId;
  const isVendorOwner = order.vendor.userId === req.user!.userId;
  if (!isOwner && !isVendorOwner && req.user!.role !== "ADMIN") throw new AppError("Forbidden", 403);
  res.json(order);
});

// Vendor marks shipped
router.post("/:id/ship", requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const schema = z.object({ trackingNumber: z.string().optional(), carrier: z.string().optional() });
  const body = schema.parse(req.body);

  const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { vendor: true } });
  if (!order || order.vendor.userId !== req.user!.userId) throw new AppError("Order not found", 404);
  if (order.status !== "PAID_IN_ESCROW") throw new AppError("Order is not funded yet", 409);

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: "SHIPPED", shippedAt: new Date(), ...body },
  });
  res.json(updated);
});

// Buyer confirms receipt -> starts (or immediately triggers) escrow release
router.post("/:id/confirm-delivery", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.id } });
  if (!order || order.buyerId !== req.user!.userId) throw new AppError("Order not found", 404);
  if (order.status !== "SHIPPED") throw new AppError("Order has not been shipped yet", 409);

  const autoReleaseAt = new Date(Date.now() + env.autoReleaseDays * 24 * 60 * 60 * 1000);
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: "DELIVERED", deliveredAt: new Date(), autoReleaseAt },
  });

  res.json({
    order: updated,
    note: `Funds will auto-release to the vendor on ${autoReleaseAt.toISOString()} unless you file a dispute. You can also request an early release.`,
  });
});

export default router;

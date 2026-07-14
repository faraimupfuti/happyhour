import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, requireRole, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";
import {
  readEscrowOrder,
  releaseEscrow,
  refundEscrow,
  markEscrowDisputed,
  resolveDisputeOnChain,
  toUsdcUnits,
  fromUsdcUnits,
} from "../services/escrow.service";

const router = Router();
router.use(requireAuth);

router.get("/:orderId/status", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({
    where: { id: req.params.orderId },
    include: { vendor: true, payment: true },
  });
  if (!order) throw new AppError("Order not found", 404);
  if (order.buyerId !== req.user!.userId && order.vendor.userId !== req.user!.userId && req.user!.role !== "ADMIN") {
    throw new AppError("Forbidden", 403);
  }

  try {
    const onChain = await readEscrowOrder(order.id);
    res.json({
      dbStatus: order.status,
      dbEscrowStatus: order.escrowStatus,
      onChain: {
        status: ["NONE", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED"][onChain.status],
        amountUsdc: fromUsdcUnits(onChain.amount),
        autoReleaseAt: onChain.autoReleaseAt ? new Date(onChain.autoReleaseAt * 1000) : null,
      },
    });
  } catch (err) {
    res.json({ dbStatus: order.status, dbEscrowStatus: order.escrowStatus, onChain: null });
  }
});

router.post("/:orderId/release-early", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.orderId } });
  if (!order || order.buyerId !== req.user!.userId) throw new AppError("Order not found", 404);
  if (order.status !== "DELIVERED") throw new AppError("Order must be marked delivered first", 409);
  if (order.escrowStatus !== "FUNDED") throw new AppError("Order is not currently in escrow", 409);

  const txHash = await releaseEscrow(order.id);
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: "COMPLETED", escrowStatus: "RELEASED", escrowTxHashRelease: txHash, completedAt: new Date() },
  });
  res.json({ order: updated, txHash });
});

router.post("/:orderId/refund", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.orderId }, include: { vendor: true } });
  if (!order) throw new AppError("Order not found", 404);

  const isVendorOwner = order.vendor.userId === req.user!.userId;
  if (!isVendorOwner && req.user!.role !== "ADMIN") throw new AppError("Forbidden", 403);
  if (!["PAID_IN_ESCROW", "DISPUTED"].includes(order.status)) {
    throw new AppError("Order is not eligible for refund in its current state", 409);
  }

  const txHash = await refundEscrow(order.id);
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: "REFUNDED", escrowStatus: "REFUNDED", escrowTxHashRelease: txHash },
  });
  res.json({ order: updated, txHash });
});

const disputeSchema = z.object({ reason: z.string().min(10), evidenceUrls: z.array(z.string().url()).default([]) });

router.post("/:orderId/dispute", async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.orderId }, include: { vendor: true } });
  if (!order) throw new AppError("Order not found", 404);
  const isBuyer = order.buyerId === req.user!.userId;
  const isVendorOwner = order.vendor.userId === req.user!.userId;
  if (!isBuyer && !isVendorOwner) throw new AppError("Forbidden", 403);
  if (!["PAID_IN_ESCROW", "SHIPPED", "DELIVERED"].includes(order.status)) {
    throw new AppError("Order is not in a disputable state", 409);
  }

  const body = disputeSchema.parse(req.body);
  const txHash = await markEscrowDisputed(order.id);

  const [dispute] = await prisma.$transaction([
    prisma.dispute.create({
      data: { orderId: order.id, filedById: req.user!.userId, reason: body.reason, evidenceUrls: body.evidenceUrls },
    }),
    prisma.order.update({ where: { id: order.id }, data: { status: "DISPUTED", escrowStatus: "DISPUTED" } }),
  ]);

  res.status(201).json({ dispute, escrowTxHash: txHash });
});

const resolveSchema = z.object({
  resolution: z.enum(["RELEASE", "REFUND", "SPLIT"]),
  vendorAmountUsdc: z.number().nonnegative().optional(),
  buyerAmountUsdc: z.number().nonnegative().optional(),
  note: z.string().optional(),
});

router.post("/:orderId/dispute/resolve", requireRole("ADMIN", "ARBITER"), async (req: AuthedRequest, res) => {
  const order = await prisma.order.findUnique({ where: { id: req.params.orderId }, include: { dispute: true } });
  if (!order || !order.dispute) throw new AppError("Dispute not found", 404);

  const body = resolveSchema.parse(req.body);
  let txHash: string;

  if (body.resolution === "RELEASE") {
    txHash = await releaseEscrow(order.id);
  } else if (body.resolution === "REFUND") {
    txHash = await refundEscrow(order.id);
  } else {
    if (body.vendorAmountUsdc === undefined || body.buyerAmountUsdc === undefined) {
      throw new AppError("vendorAmountUsdc and buyerAmountUsdc are required for a split", 422);
    }
    txHash = await resolveDisputeOnChain(order.id, toUsdcUnits(body.vendorAmountUsdc), toUsdcUnits(body.buyerAmountUsdc));
  }

  const [dispute] = await prisma.$transaction([
    prisma.dispute.update({
      where: { orderId: order.id },
      data: {
        status:
          body.resolution === "RELEASE" ? "RESOLVED_RELEASE" : body.resolution === "REFUND" ? "RESOLVED_REFUND" : "RESOLVED_SPLIT",
        resolutionNote: body.note,
        resolvedAt: new Date(),
      },
    }),
    prisma.order.update({
      where: { id: order.id },
      data: {
        status: body.resolution === "REFUND" ? "REFUNDED" : "COMPLETED",
        escrowStatus: body.resolution === "REFUND" ? "REFUNDED" : "RELEASED",
        escrowTxHashRelease: txHash,
        completedAt: new Date(),
      },
    }),
  ]);

  res.json({ dispute, txHash });
});

export default router;

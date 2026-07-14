import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, requireRole, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";

const router = Router();

// Public: browse vendor storefronts
router.get("/", async (_req, res) => {
  const vendors = await prisma.vendor.findMany({
    where: { status: "APPROVED" },
    select: { id: true, storeName: true, slug: true, logoUrl: true, description: true },
  });
  res.json(vendors);
});

router.get("/:slug", async (req, res) => {
  const vendor = await prisma.vendor.findUnique({
    where: { slug: req.params.slug },
    include: { products: { where: { status: "ACTIVE" } } },
  });
  if (!vendor || vendor.status !== "APPROVED") throw new AppError("Vendor not found", 404);
  res.json(vendor);
});

// Vendor: manage own store
const updateSchema = z.object({
  storeName: z.string().min(1).optional(),
  description: z.string().optional(),
  logoUrl: z.string().url().optional(),
  payoutWallet: z.string().optional(), // USDC payout address
});

router.patch("/me", requireAuth, requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const body = updateSchema.parse(req.body);
  const vendor = await prisma.vendor.update({
    where: { userId: req.user!.userId },
    data: body,
  });
  res.json(vendor);
});

router.get("/me/dashboard", requireAuth, requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const vendor = await prisma.vendor.findUnique({ where: { userId: req.user!.userId } });
  if (!vendor) throw new AppError("Vendor profile not found", 404);

  const [orders, products, payouts] = await Promise.all([
    prisma.order.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.product.findMany({ where: { vendorId: vendor.id } }),
    prisma.payout.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "desc" } }),
  ]);

  const totalInEscrow = orders
    .filter((o) => o.escrowStatus === "FUNDED")
    .reduce((sum, o) => sum + Number(o.totalUsdc), 0);
  const totalCompleted = orders
    .filter((o) => o.status === "COMPLETED")
    .reduce((sum, o) => sum + Number(o.totalUsdc), 0);

  res.json({ vendor, orders, products, payouts, stats: { totalInEscrow, totalCompleted } });
});

// Admin: approve/suspend vendors
router.patch("/:id/status", requireAuth, requireRole("ADMIN"), async (req, res) => {
  const schema = z.object({ status: z.enum(["APPROVED", "SUSPENDED", "REJECTED", "PENDING"]) });
  const { status } = schema.parse(req.body);
  const vendor = await prisma.vendor.update({ where: { id: req.params.id }, data: { status } });
  res.json(vendor);
});

export default router;

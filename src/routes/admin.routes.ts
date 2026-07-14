import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requireAuth, requireRole } from "../middleware/auth";

const router = Router();
router.use(requireAuth, requireRole("ADMIN"));

router.get("/stats", async (_req, res) => {
  const [userCount, vendorCount, productCount, orders] = await Promise.all([
    prisma.user.count(),
    prisma.vendor.count({ where: { status: "APPROVED" } }),
    prisma.product.count({ where: { status: "ACTIVE" } }),
    prisma.order.findMany({ select: { status: true, escrowStatus: true, totalUsdc: true, platformFeeUsdc: true } }),
  ]);

  const totalGMV = orders.reduce((sum, o) => sum + Number(o.totalUsdc), 0);
  const totalInEscrow = orders.filter((o) => o.escrowStatus === "FUNDED").reduce((sum, o) => sum + Number(o.totalUsdc), 0);
  const totalFeesEarned = orders
    .filter((o) => o.status === "COMPLETED")
    .reduce((sum, o) => sum + Number(o.platformFeeUsdc), 0);
  const disputedCount = orders.filter((o) => o.status === "DISPUTED").length;

  res.json({ userCount, vendorCount, productCount, totalGMV, totalInEscrow, totalFeesEarned, disputedCount, orderCount: orders.length });
});

router.get("/vendors/pending", async (_req, res) => {
  const vendors = await prisma.vendor.findMany({ where: { status: "PENDING" }, include: { user: { select: { email: true, name: true } } } });
  res.json(vendors);
});

router.get("/orders", async (req, res) => {
  const status = req.query.status as string | undefined;
  const orders = await prisma.order.findMany({
    where: status ? { status: status as any } : undefined,
    include: { vendor: { select: { storeName: true } }, buyer: { select: { email: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json(orders);
});

router.get("/disputes", async (_req, res) => {
  const disputes = await prisma.dispute.findMany({
    where: { status: { in: ["OPEN", "UNDER_REVIEW"] } },
    include: { order: { include: { vendor: { select: { storeName: true } }, items: true } }, filedBy: { select: { email: true, name: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json(disputes);
});

export default router;

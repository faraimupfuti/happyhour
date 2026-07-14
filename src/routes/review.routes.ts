import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";

const router = Router();

const reviewSchema = z.object({
  productId: z.string().uuid(),
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(2000).optional(),
});

// Only buyers who have a COMPLETED order containing this product may review it.
router.post("/", requireAuth, async (req: AuthedRequest, res) => {
  const body = reviewSchema.parse(req.body);

  const purchased = await prisma.orderItem.findFirst({
    where: {
      productId: body.productId,
      order: { buyerId: req.user!.userId, status: "COMPLETED" },
    },
  });
  if (!purchased) throw new AppError("You can only review products from completed orders", 403);

  const review = await prisma.review.upsert({
    where: { productId_userId: { productId: body.productId, userId: req.user!.userId } },
    update: { rating: body.rating, comment: body.comment },
    create: { productId: body.productId, userId: req.user!.userId, rating: body.rating, comment: body.comment },
  });
  res.status(201).json(review);
});

router.get("/product/:productId", async (req, res) => {
  const reviews = await prisma.review.findMany({
    where: { productId: req.params.productId },
    include: { user: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json(reviews);
});

export default router;

import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";

const router = Router();
router.use(requireAuth);

router.get("/", async (req: AuthedRequest, res) => {
  const items = await prisma.cartItem.findMany({
    where: { userId: req.user!.userId },
    include: { product: { include: { vendor: { select: { storeName: true, slug: true } } } } },
  });
  res.json(items);
});

const addSchema = z.object({ productId: z.string().uuid(), quantity: z.number().int().positive().default(1) });

router.post("/", async (req: AuthedRequest, res) => {
  const body = addSchema.parse(req.body);
  const product = await prisma.product.findUnique({ where: { id: body.productId } });
  if (!product || product.status !== "ACTIVE") throw new AppError("Product not available", 404);
  if (product.stock < body.quantity) throw new AppError("Insufficient stock", 409);

  const item = await prisma.cartItem.upsert({
    where: { userId_productId: { userId: req.user!.userId, productId: body.productId } },
    update: { quantity: { increment: body.quantity } },
    create: { userId: req.user!.userId, productId: body.productId, quantity: body.quantity },
  });
  res.status(201).json(item);
});

router.patch("/:productId", async (req: AuthedRequest, res) => {
  const schema = z.object({ quantity: z.number().int().min(0) });
  const { quantity } = schema.parse(req.body);

  if (quantity === 0) {
    await prisma.cartItem.deleteMany({ where: { userId: req.user!.userId, productId: req.params.productId } });
    return res.status(204).send();
  }
  const item = await prisma.cartItem.update({
    where: { userId_productId: { userId: req.user!.userId, productId: req.params.productId } },
    data: { quantity },
  });
  res.json(item);
});

router.delete("/:productId", async (req: AuthedRequest, res) => {
  await prisma.cartItem.deleteMany({ where: { userId: req.user!.userId, productId: req.params.productId } });
  res.status(204).send();
});

export default router;

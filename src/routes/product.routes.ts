import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth, requireRole, AuthedRequest } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";

const router = Router();

router.get("/", async (req, res) => {
  const { q, category, vendorSlug, minPrice, maxPrice, page = "1", limit = "20" } = req.query as Record<string, string>;

  const where: any = { status: "ACTIVE" };
  if (q) where.title = { contains: q, mode: "insensitive" };
  if (category) where.category = { slug: category };
  if (vendorSlug) where.vendor = { slug: vendorSlug };
  if (minPrice || maxPrice) {
    where.priceUsdc = {};
    if (minPrice) where.priceUsdc.gte = minPrice;
    if (maxPrice) where.priceUsdc.lte = maxPrice;
  }

  const take = Math.min(parseInt(limit, 10) || 20, 100);
  const skip = (parseInt(page, 10) - 1) * take;

  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: { vendor: { select: { storeName: true, slug: true } }, category: true },
      take,
      skip,
      orderBy: { createdAt: "desc" },
    }),
    prisma.product.count({ where }),
  ]);

  res.json({ items, total, page: Number(page), limit: take });
});

router.get("/:id", async (req, res) => {
  const product = await prisma.product.findUnique({
    where: { id: req.params.id },
    include: {
      vendor: { select: { storeName: true, slug: true, id: true } },
      category: true,
      reviews: { include: { user: { select: { name: true } } } },
    },
  });
  if (!product) throw new AppError("Product not found", 404);
  res.json(product);
});

const productSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  priceUsdc: z.number().positive(),
  compareAtUsdc: z.number().positive().optional(),
  images: z.array(z.string().url()).default([]),
  stock: z.number().int().min(0).default(0),
  sku: z.string().optional(),
  categoryId: z.string().uuid().optional(),
  weightGrams: z.number().int().positive().optional(),
});

router.post("/", requireAuth, requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const vendor = await prisma.vendor.findUnique({ where: { userId: req.user!.userId } });
  if (!vendor) throw new AppError("Vendor profile not found", 404);
  if (vendor.status !== "APPROVED") throw new AppError("Vendor not yet approved by admin", 403);

  const body = productSchema.parse(req.body);
  const slug = `${body.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString(36)}`;

  const product = await prisma.product.create({
    data: { ...body, slug, vendorId: vendor.id, status: "ACTIVE" },
  });
  res.status(201).json(product);
});

router.patch("/:id", requireAuth, requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const vendor = await prisma.vendor.findUnique({ where: { userId: req.user!.userId } });
  const product = await prisma.product.findUnique({ where: { id: req.params.id } });
  if (!product || product.vendorId !== vendor?.id) throw new AppError("Product not found", 404);

  const body = productSchema.partial().parse(req.body);
  const updated = await prisma.product.update({ where: { id: product.id }, data: body });
  res.json(updated);
});

router.delete("/:id", requireAuth, requireRole("VENDOR"), async (req: AuthedRequest, res) => {
  const vendor = await prisma.vendor.findUnique({ where: { userId: req.user!.userId } });
  const product = await prisma.product.findUnique({ where: { id: req.params.id } });
  if (!product || product.vendorId !== vendor?.id) throw new AppError("Product not found", 404);

  await prisma.product.update({ where: { id: product.id }, data: { status: "ARCHIVED" } });
  res.status(204).send();
});

export default router;

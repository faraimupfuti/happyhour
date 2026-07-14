import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { hashPassword, comparePassword, signToken } from "../utils/auth";
import { AppError } from "../middleware/errorHandler";

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1),
  role: z.enum(["BUYER", "VENDOR"]).default("BUYER"),
  walletAddress: z.string().optional(),
  // required if registering as a vendor
  storeName: z.string().optional(),
});

router.post("/register", async (req, res) => {
  const body = registerSchema.parse(req.body);

  const existing = await prisma.user.findUnique({ where: { email: body.email } });
  if (existing) throw new AppError("Email already registered", 409);

  if (body.role === "VENDOR" && !body.storeName) {
    throw new AppError("storeName is required to register as a vendor", 422);
  }

  const passwordHash = await hashPassword(body.password);

  const user = await prisma.user.create({
    data: {
      email: body.email,
      passwordHash,
      name: body.name,
      role: body.role,
      walletAddress: body.walletAddress,
      ...(body.role === "VENDOR"
        ? {
            vendor: {
              create: {
                storeName: body.storeName!,
                slug: body.storeName!.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
                status: "PENDING",
              },
            },
          }
        : {}),
    },
    include: { vendor: true },
  });

  const token = signToken({ userId: user.id, role: user.role });
  res.status(201).json({
    token,
    user: { id: user.id, email: user.email, name: user.name, role: user.role, vendor: user.vendor },
  });
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

router.post("/login", async (req, res) => {
  const body = loginSchema.parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: body.email }, include: { vendor: true } });
  if (!user) throw new AppError("Invalid credentials", 401);

  const valid = await comparePassword(body.password, user.passwordHash);
  if (!valid) throw new AppError("Invalid credentials", 401);

  const token = signToken({ userId: user.id, role: user.role });
  res.json({
    token,
    user: { id: user.id, email: user.email, name: user.name, role: user.role, vendor: user.vendor },
  });
});

export default router;

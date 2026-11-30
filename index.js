import fbrReferenceRouter, { createReferenceRouter } from "./routes/fbrReference.js";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import mongoose from "mongoose";
import connectToDb from "./db.js";
import { assertMongoEnv } from "./config/env.js";
import authRouter from './routes/auth.js';
import BuyerRoutes from "./routes/buyerRoutes.js";
import itemRoutes from "./routes/itemRoutes.js";
import sellerRoutes from "./routes/sellerRoutes.js"
import invoiceRouters from "./routes/invoice1.js"
import userRouter from "./routes/user.js";
import sandboxRouter from "./routes/sandboxRoutes.js";
import petroleumInvoiceRouter from "./routes/petroleumInvoices.js";

dotenv.config();
const app = express();
let dbConnectionPromise = null;
let envValidationError = null;

try {
  assertMongoEnv();
} catch (error) {
  envValidationError = error;
  console.error(error.message);
}

const ensureDbConnection = async () => {
  if (envValidationError) {
    throw envValidationError;
  }

  if (mongoose.connection.readyState === 1) return;

  if (!dbConnectionPromise) {
    dbConnectionPromise = connectToDb()
      .then(() => {
        if (mongoose.connection.readyState !== 1) {
          throw new Error("Database connection failed");
        }
      })
      .finally(() => {
        if (mongoose.connection.readyState !== 1) {
          dbConnectionPromise = null;
        }
      });
  }

  await dbConnectionPromise;
};

const allowedOrigins = (process.env.CORS_ORIGINS || (process.env.VERCEL ? "" : "http://localhost:5173"))
  .split(",").map((value) => value.trim()).filter(Boolean);
app.use(cors({ origin(origin, callback) {
  callback(null, !origin || allowedOrigins.includes(origin));
} }));
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public/uploads"));
app.use(async (req, res, next) => {
  try {
    await ensureDbConnection();
    next();
  } catch (error) {
    console.error("Database connection error:", error);
    res.status(500).json({
      success: false,
      error: "Database connection failed",
      message: "Database connection failed",
    });
  }
});
app.use("/api/auth", authRouter);
app.use("/api/fbr/reference", fbrReferenceRouter);
app.use("/api/buyer", BuyerRoutes);
app.use("/api/items", itemRoutes);
app.use("/api/seller", sellerRoutes);
app.use("/api/user", userRouter);
app.use("/api/create", invoiceRouters);
app.use("/api/sandbox/reference", createReferenceRouter({ sandbox: true }));
app.use("/api/sandbox", sandboxRouter);
app.use("/api/petroleum-invoices", petroleumInvoiceRouter);

if (!process.env.VERCEL) {
  const port = Number(process.env.PORT) || 2703;
  app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });
}
export default app;

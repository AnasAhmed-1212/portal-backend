import express from "express";
import verifyUser from "../middleWare/authMiddleware.js";
import { requirePetroleumAccess } from "../middleWare/petroleumAccess.js";
import handlers from "../controller/petroleumInvoiceController.js";

const router = express.Router();
router.use(verifyUser, requirePetroleumAccess);
router.get("/", handlers.list);
router.post("/", handlers.create);
router.get("/:id", handlers.get);
router.put("/:id", handlers.update);
router.delete("/:id", handlers.remove);
router.post("/:id/validate", handlers.validate);
router.post("/:id/publish", handlers.publish);
export default router;

import mongoose from "mongoose";

// Separate collection: ordinary invoice queries, dashboards and editors never read these records.
const schema = new mongoose.Schema({
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: "Seller", required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  buyerId: { type: mongoose.Schema.Types.ObjectId, ref: "Buyer", default: null },
  itemLinks: [{ _id: false, itemId: { type: mongoose.Schema.Types.ObjectId, ref: "Item", default: null }, unitPrice: { type: Number, min: 0, default: null } }],
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  scenarioId: { type: String, enum: ["SN012"], default: "SN012" },
  status: { type: String, enum: ["draft", "submitting", "published", "uncertain"], default: "draft" },
  invoiceNumber: { type: String, default: "" },
  validationResponse: { type: mongoose.Schema.Types.Mixed, default: null },
  fbrResponse: { type: mongoose.Schema.Types.Mixed, default: null },
  lastValidatedAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  publishedAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ sellerId: 1, createdAt: -1 });
export default mongoose.model("PetroleumInvoice", schema);

import mongoose from "mongoose";
import PetroleumInvoice from "../models/petroleumInvoice.js";
import Seller from "../models/seller.js";
import Buyer from "../models/buyer.js";
import Item from "../models/item.js";
import { decryptToken, tokenContext } from "../security/tokenVault.js";
import { audit } from "../security/audit.js";
import { normalizePetroleumPayload, requestPetroleumFbr } from "../services/petroleumFbr.js";
import { resolvePetroleumSelection } from "../services/petroleumSelection.js";

const problem = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const sellerIdOf = (user) => String(user.sellerId?._id || user.sellerId || "");
const scope = (req) => req.user.role === "admin" ? {} : { sellerId: sellerIdOf(req.user) };
const invoiceFilter = (req) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) problem(400, "Invalid petroleum invoice ID");
  return { ...scope(req), _id: req.params.id };
};
const checkVersion = (req, invoice) => {
  if (req.body.updatedAt && new Date(req.body.updatedAt).getTime() !== new Date(invoice.updatedAt).getTime()) {
    problem(409, "The invoice changed. Reload it before validating or publishing.");
  }
};
const handle = (action) => async (req, res) => {
  try { await action(req, res); }
  catch (error) { res.status(error.status || 500).json({ success: false, error: error.status ? error.message : "Petroleum invoice operation failed. Please try again or contact your administrator." }); }
};

export const createPetroleumHandlers = ({ Model = PetroleumInvoice, SellerModel = Seller, BuyerModel = Buyer, ItemModel = Item, requestFbr = requestPetroleumFbr, auditEvent = audit } = {}) => {
  const loadSeller = async (req, id, withToken = false) => {
    if (!mongoose.Types.ObjectId.isValid(id)) problem(400, "Select a seller");
    if (req.user.role !== "admin" && String(id) !== sellerIdOf(req.user)) problem(403, "Access denied for this seller");
    const seller = await SellerModel.findById(id).select(withToken ? "+fbrToken" : "-fbrToken");
    if (!seller || !seller.isActive) problem(400, "An active seller is required");
    return seller;
  };
  const loadInvoice = async (req) => {
    const invoice = await Model.findOne(invoiceFilter(req));
    if (!invoice) problem(404, "Petroleum invoice not found");
    return invoice;
  };
  const getToken = (seller) => {
    try { return decryptToken(seller.fbrToken, tokenContext("Seller", seller._id, "fbrToken")); }
    catch { problem(400, "The seller's FBR token could not be read. Ask an administrator to check token configuration."); }
  };
  return {
    list: handle(async (req, res) => {
      const page = Number(req.query.page || 1);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000) problem(400, "Invalid page number");
      const limit = 20;
      const filter = scope(req);
      if (req.query.sellerId) {
        if (!mongoose.Types.ObjectId.isValid(req.query.sellerId)) problem(400, "Invalid seller ID");
        if (req.user.role !== "admin" && req.query.sellerId !== sellerIdOf(req.user)) problem(403, "Access denied for this seller");
        filter.sellerId = req.query.sellerId;
      }
      if (req.query.status !== undefined) {
        if (!["published", "unpublished"].includes(req.query.status)) problem(400, "Invalid invoice status");
        filter.status = req.query.status === "published" ? "published" : { $ne: "published" };
      }
      const [data, total] = await Promise.all([
        Model.find(filter).select("sellerId payload.buyerBusinessName payload.sellerBusinessName payload.invoiceDate payload.invoiceRefNo payload.items.totalValues status invoiceNumber createdAt updatedAt publishedAt")
          .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        Model.countDocuments(filter),
      ]);
      res.json({ success: true, data, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    }),
    get: handle(async (req, res) => res.json({ success: true, data: await loadInvoice(req) })),
    create: handle(async (req, res) => {
      const sellerId = req.user.role === "admin" ? req.body.sellerId : sellerIdOf(req.user);
      if (req.user.role !== "admin" && req.body.sellerId && req.body.sellerId !== sellerId) problem(403, "Access denied for this seller");
      const seller = await loadSeller(req, sellerId);
      const selection = await resolvePetroleumSelection({ input: req.body.payload, seller,
        buyerId: req.body.buyerId, itemLinks: req.body.itemLinks, BuyerModel, ItemModel });
      const data = await Model.create({ sellerId: seller._id, createdBy: req.user._id, ...selection });
      res.status(201).json({ success: true, data });
    }),
    update: handle(async (req, res) => {
      const invoice = await loadInvoice(req);
      if (invoice.status !== "draft") problem(409, "Only draft petroleum invoices can be edited");
      if (req.body.sellerId && req.body.sellerId !== String(invoice.sellerId)) problem(400, "The seller cannot be changed on an existing invoice");
      const seller = await loadSeller(req, invoice.sellerId);
      const selection = await resolvePetroleumSelection({ input: req.body.payload, seller,
        buyerId: Object.hasOwn(req.body, "buyerId") ? req.body.buyerId : invoice.buyerId,
        itemLinks: Object.hasOwn(req.body, "itemLinks") ? req.body.itemLinks : invoice.itemLinks,
        BuyerModel, ItemModel });
      const data = await Model.findOneAndUpdate({ ...invoiceFilter(req), status: "draft", updatedAt: req.body.updatedAt || invoice.updatedAt },
        { $set: { ...selection, validationResponse: null, fbrResponse: null, lastValidatedAt: null } }, { new: true, runValidators: true });
      if (!data) problem(409, "The invoice changed. Reload it before saving.");
      res.json({ success: true, data });
    }),
    remove: handle(async (req, res) => {
      const data = await Model.findOneAndDelete({ ...invoiceFilter(req), status: "draft" });
      if (!data) problem(409, "Only an existing draft petroleum invoice can be deleted");
      res.json({ success: true, message: "Draft deleted" });
    }),
    validate: handle(async (req, res) => {
      const invoice = await loadInvoice(req);
      checkVersion(req, invoice);
      if (invoice.status !== "draft") problem(409, "Only drafts can be validated");
      const seller = await loadSeller(req, invoice.sellerId, true);
      // Keep the saved seller snapshot, but reject an identity change before using its credential.
      const payload = normalizePetroleumPayload(invoice.payload, seller, { forFbr: true });
      let result;
      try { result = await requestFbr("validate", getToken(seller), payload); }
      catch (error) { if (error.status) throw error; problem(502, "FBR validation could not be reached. The invoice has not been submitted."); }
      const data = await Model.findOneAndUpdate({ ...invoiceFilter(req), status: "draft", updatedAt: invoice.updatedAt },
        { $set: { validationResponse: result.body, fbrResponse: null, lastValidatedAt: result.valid ? new Date() : null } }, { new: true });
      if (!data) problem(409, "The invoice changed during validation. Reload it and validate again.");
      res.status(result.valid ? 200 : 422).json({ success: result.valid, data, error: result.valid ? undefined : result.error, fbrResponse: result.body });
    }),
    publish: handle(async (req, res) => {
      const invoice = await loadInvoice(req);
      checkVersion(req, invoice);
      if (invoice.status !== "draft") problem(409, "This invoice is already published, being submitted, or awaiting confirmation");
      const seller = await loadSeller(req, invoice.sellerId, true);
      const payload = normalizePetroleumPayload(invoice.payload, seller, { forFbr: true });
      const token = getToken(seller);
      // Compare-and-set prevents duplicate requests and blocks editing/deleting during submission.
      const locked = await Model.findOneAndUpdate({ ...invoiceFilter(req), status: "draft", updatedAt: invoice.updatedAt },
        { $set: { status: "submitting", submittedAt: new Date() } }, { new: true });
      if (!locked) problem(409, "The invoice changed or another submission is already in progress");
      let postStarted = false;
      try {
        const validation = await requestFbr("validate", token, payload);
        if (!validation.valid) {
          await Model.updateOne({ _id: locked._id, status: "submitting" }, { $set: { status: "draft", validationResponse: validation.body, fbrResponse: null, lastValidatedAt: null } });
          return res.status(422).json({ success: false, error: validation.error, fbrResponse: validation.body });
        }
        postStarted = true;
        const result = await requestFbr("publish", token, payload);
        if (!result.valid) {
          // Only an explicit FBR rejection is safe to retry. All ambiguous responses stay blocked.
          const statuses = result.body?.validationResponse?.invoiceStatuses ?? result.body?.invoiceStatuses;
          const hasItemReceipt = Array.isArray(statuses) && statuses.some((item) => item?.invoiceNo || item?.invoiceNumber);
          const hasReceipt = result.invoiceNumber || result.body?.invoiceNumber || hasItemReceipt;
          const rejected = !hasReceipt && (result.malformed || result.body?.validationResponse?.statusCode === "01");
          await Model.updateOne({ _id: locked._id, status: "submitting" }, { $set: { status: rejected ? "draft" : "uncertain", fbrResponse: result.body } });
          return res.status(rejected ? 422 : 502).json({ success: false, error: rejected ? result.error : "FBR acceptance is unconfirmed. Do not resubmit; ask your administrator to check FBR/IRIS first.", fbrResponse: result.body });
        }
        const data = await Model.findOneAndUpdate({ _id: locked._id, status: "submitting" }, { $set: {
          status: "published", invoiceNumber: result.invoiceNumber, fbrResponse: result.body,
          validationResponse: validation.body, lastValidatedAt: new Date(), publishedAt: new Date(),
        } }, { new: true });
        if (!data) throw new Error("Receipt storage failed");
        await auditEvent(req, "petroleum.fbr.accepted", data._id);
        return res.json({ success: true, data, message: "Petroleum invoice published to FBR" });
      } catch {
        // A failure after POST may mean FBR already issued an invoice. Never release that lock for retry.
        await Model.updateOne({ _id: locked._id, status: "submitting" }, { $set: { status: postStarted ? "uncertain" : "draft" } });
        problem(502, postStarted ? "FBR acceptance is unconfirmed. Do not resubmit; contact your administrator to reconcile it in FBR/IRIS." : "FBR validation could not be reached. The invoice has not been submitted.");
      }
    }),
  };
};
export default createPetroleumHandlers();

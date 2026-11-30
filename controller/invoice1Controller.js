import { decryptToken, tokenContext } from "../security/tokenVault.js";
import { audit } from "../security/audit.js";
import Invoice from "../models/invoice1.js";
import Seller from "../models/seller.js";
import mongoose from "mongoose";
import { inspectFbrInvoiceResponse } from "../services/fbrInvoiceResponse.js";

const FBR_API_BASE_URL = String(
  process.env.FBR_API_BASE_URL || "https://gw.fbr.gov.pk/di_data/v1/di"
).replace(/\/+$/, "");
const FBR_PRODUCTION_VALIDATE_ENDPOINT = `${FBR_API_BASE_URL}/validateinvoicedata`;
const FBR_PRODUCTION_POST_ENDPOINT = `${FBR_API_BASE_URL}/postinvoicedata`;
const FBR_TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const editableInvoice = { isPublished: { $ne: true }, fbrPostPending: { $ne: true } };
const pendingMessage = "FBR publication is awaiting confirmation. Ask your administrator to reconcile this invoice in FBR/IRIS.";

const roundMoney = (value) => Math.round((value + Number.EPSILON * Math.abs(value)) * 100) / 100;

const calculateLineTax = (item) => {
  if (item.rate === "Exempt") return 0;
  if (/^3rd schedule goods$/i.test(item.saleType)) return null;
  const percentage = /^(\d+(?:\.\d+)?)%$/.exec(item.rate);
  if (percentage) return roundMoney(item.valueSalesExcludingST * Number(percentage[1]) / 100);
  const combined = /^(\d+(?:\.\d+)?)% along with rupees (\d+(?:\.\d+)?) per kilogram$/i.exec(item.rate);
  if (combined) return roundMoney(item.valueSalesExcludingST * Number(combined[1]) / 100 + item.quantity * Number(combined[2]));
  const perUnit = /^(?:rs\.?\s*|rupees\s+)(\d+(?:\.\d+)?)\s*(?:per\s+|\/\s*)(?:unit|kilogram|kg)$/i.exec(item.rate);
  return perUnit ? roundMoney(item.quantity * Number(perUnit[1])) : null;
};

const getUserSellerId = (user) => user?.sellerId?._id?.toString?.() || user?.sellerId?.toString?.() || null;

const getInvoiceTotal = (invoice) => {
  const itemsTotal = (invoice.items || []).reduce((sum, item) => sum + (Number(item.totalValues) || 0), 0);
  if (itemsTotal > 0) return itemsTotal;

  const fallbackTotals = [invoice?.amount, invoice?.totalAmount, invoice?.grandTotal]
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);

  return fallbackTotals.length ? fallbackTotals[0] : 0;
};

const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toStringValue = (value, fallback = "") => {
  if (value === undefined || value === null) return fallback;
  return String(value);
};

const toCleanStringValue = (value, fallback = "") =>
  toStringValue(value, fallback)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// FBR validation rejects escaped double quotes in product descriptions.
const toFbrProductDescription = (value) => toCleanStringValue(value)
  .replace(/(\d)"/g, "$1 inch")
  .replaceAll('"', "")
  .trim();

const toPetroleumLevyNumber = (value, fallback = Number.NaN) => {
  // Backward compatibility for invoices saved before this field became numeric.
  if (String(value ?? "").trim().toLowerCase() === "no levy") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const normalizeInvoicePetroleumLevies = (items) => {
  if (!Array.isArray(items)) return items;

  const normalizedItems = items.map((item, index) => {
    const normalizedItem = { ...item };
    const isPetroleumProduct =
      toCleanStringValue(normalizedItem.saleType, "").toLowerCase() === "petroleum products";

    if (isPetroleumProduct && normalizedItem.petroleumLevyOn != null && normalizedItem.petroleumLevyOn !== "") {
      const levy = toPetroleumLevyNumber(normalizedItem.petroleumLevyOn);
      if (!Number.isFinite(levy)) {
        throw new Error(`items[${index}].petroleumLevyOn must be a non-negative number`);
      }
      normalizedItem.petroleumLevyOn = levy;
    }

    return normalizedItem;
  });

  return normalizedItems;
};

const normalizeRegistrationNumber = (value) => {
  const compactValue = toStringValue(value, "").trim().replace(/[\s-]/g, "").toUpperCase();

  // FBR registration numbers can be a letter followed by six digits (for example, D389505).
  // Preserve that valid format while continuing to normalize numeric NTN/CNIC values.
  if (/^[A-Z]\d{6}$/.test(compactValue)) {
    return compactValue;
  }

  return compactValue.replace(/\D/g, "");
};

const toRateString = (value) => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    if (/^exempt%?$/i.test(trimmed)) return "Exempt";
    // Preserve reference API descriptions; only numeric rates need a percent sign.
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}%`;
    return trimmed.replace(/^(\d+(?:\.\d+)?)(?= along with rupees \d+(?:\.\d+)? per kilogram$)/i, "$1%");
  }
  return typeof value === "number" && Number.isFinite(value) ? `${value}%` : "";
};

const toDateOnly = (value) => {
  if (!value) return "";
  const direct = String(value).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
};

const cleanBearerToken = (value) =>
  String(value || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();

const parseFbrResponseBody = async (response) => {
  const rawBody = await response.text();
  if (!rawBody.trim()) return {};

  try {
    return JSON.parse(rawBody);
  } catch {
    return { raw: rawBody };
  }
};

const getNetworkErrorDetails = (error) => ({
  message: error?.message || "fetch failed",
  code: error?.cause?.code || error?.code || "",
  cause: error?.cause?.message || "",
});

const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const sendFbrRequest = async ({ endpoint, token, payload, maxAttempts = 1 }) => {
  let lastNetworkError = null;
  let lastResult = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      const body = await parseFbrResponseBody(response);
      lastResult = { response, body, attempt };

      const shouldRetry =
        attempt < maxAttempts && FBR_TRANSIENT_STATUSES.has(response.status) &&
        !inspectFbrInvoiceResponse(response.ok, body).malformed;
      if (!shouldRetry) return lastResult;
    } catch (error) {
      lastNetworkError = error;
      if (attempt >= maxAttempts) throw error;
    }

    await wait(350 * attempt);
  }

  if (lastResult) return lastResult;
  throw lastNetworkError || new Error("FBR request failed without a response");
};

const validateFbrPayloadPattern = (payload) => {
  const topLevelSchema = {
    invoiceType: "string",
    invoiceDate: "date",
    sellerNTNCNIC: "string",
    sellerBusinessName: "string",
    sellerProvince: "string",
    sellerAddress: "string",
    buyerNTNCNIC: "string",
    buyerBusinessName: "string",
    buyerProvince: "string",
    buyerAddress: "string",
    buyerRegistrationType: "string",
    invoiceRefNo: "string",
    items: "array",
  };

  const itemSchema = {
    hsCode: "string",
    productDescription: "string",
    rate: "string",
    uoM: "string",
    quantity: "number",
    totalValues: "number",
    valueSalesExcludingST: "number",
    fixedNotifiedValueOrRetailPrice: "number",
    salesTaxApplicable: "number",
    salesTaxWithheldAtSource: "number",
    furtherTax: "number",
    sroScheduleNo: "string",
    fedPayable: "number",
    discount: "number",
    saleType: "string",
    sroItemSerialNo: "string",
  };

  for (const [key, type] of Object.entries(topLevelSchema)) {
    if (!(key in payload)) {
      return { valid: false, error: `Missing required field: ${key}` };
    }

    if (type === "date") {
      const date = new Date(payload[key]);
      if (typeof payload[key] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload[key]) ||
        !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== payload[key]) {
        return { valid: false, error: `Invalid date format for ${key}. Expected yyyy-MM-dd` };
      }
      continue;
    }

    if (type === "array") {
      if (!Array.isArray(payload[key])) {
        return { valid: false, error: `Invalid type for ${key}. Expected array` };
      }
      continue;
    }

    if (typeof payload[key] !== type) {
      return { valid: false, error: `Invalid type for ${key}. Expected ${type}` };
    }
  }

  if (!payload.items.length) {
    return { valid: false, error: "At least one item is required in items array" };
  }

  if (!["Sale Invoice", "Debit Note", "Credit Note"].includes(payload.invoiceType)) {
    return { valid: false, error: "Select a valid invoice type" };
  }
  if (payload.invoiceType !== "Sale Invoice" && !payload.invoiceRefNo) {
    return { valid: false, error: "Enter the original FBR invoice number for this note" };
  }
  if (!["Registered", "Unregistered"].includes(payload.buyerRegistrationType)) {
    return { valid: false, error: "Select Registered or Unregistered for the buyer" };
  }
  for (const field of ["sellerBusinessName", "sellerProvince", "sellerAddress", "buyerBusinessName", "buyerProvince", "buyerAddress"]) {
    if (!payload[field]) return { valid: false, error: `${field} is required` };
  }

  for (const field of ["sellerNTNCNIC", "buyerNTNCNIC"]) {
    if (field === "buyerNTNCNIC" && payload.buyerRegistrationType === "Unregistered" && !payload[field]) {
      continue;
    }
    if (!/^(?:\d{7}|\d{13}|[A-Z]\d{6})$/.test(payload[field])) {
      return {
        valid: false,
        error: `${field} must contain 7 digits, 13 digits, or a letter followed by 6 digits`,
      };
    }
  }

  for (let index = 0; index < payload.items.length; index += 1) {
    const item = payload.items[index];
    for (const [key, type] of Object.entries(itemSchema)) {
      if (!(key in item)) {
        return { valid: false, error: `Missing required item field: items[${index}].${key}` };
      }

      if (typeof item[key] !== type) {
        return {
          valid: false,
          error: `Invalid type for items[${index}].${key}. Expected ${type}`,
        };
      }
      if (type === "number" && (!Number.isFinite(item[key]) || item[key] < 0)) {
        return { valid: false, error: `Item ${index + 1}: ${key} must be a non-negative amount` };
      }
    }
    const line = `Item ${index + 1}`;
    for (const field of ["hsCode", "productDescription", "rate", "uoM", "saleType"]) {
      if (!item[field]) return { valid: false, error: `${line}: ${field} is required` };
    }
    if (!/^\d{4}\.\d{4}$/.test(item.hsCode)) {
      return { valid: false, error: `${line}: HS code must use 0000.0000 format` };
    }
    if (item.extraTax !== undefined && (!Number.isFinite(item.extraTax) || item.extraTax < 0)) {
      return { valid: false, error: `${line}: Extra tax must be a non-negative amount` };
    }
    if (/^3rd schedule goods$/i.test(item.saleType) && item.fixedNotifiedValueOrRetailPrice <= 0) {
      return { valid: false, error: `${line}: Third Schedule goods require a fixed notified value or retail price` };
    }
    const expectedTax = calculateLineTax(item);
    if (expectedTax !== null && Math.abs(item.salesTaxApplicable - expectedTax) > 0.000001) {
      return {
        valid: false,
        error: `${line}: Sales tax is ${item.salesTaxApplicable.toFixed(2)}, but the submitted sales value and rate give ${expectedTax.toFixed(2)}. Edit and save the invoice before publishing.`,
      };
    }

  }

  return { valid: true };
};

const buildFbrItem = (item) => {
  const valueSalesExcludingST = toNumber(item.valueSalesExcludingST, 0);
  const salesTaxApplicable = toNumber(item.salesTaxApplicable, 0);
  const saleType = toCleanStringValue(item.saleType, "");
  // FBR expects a numeric zero for blank extra tax on standard-rate goods.
  const defaultExtraTax = saleType.toLowerCase() === "goods at standard rate (default)" ? 0 : undefined;
  const extraTax = item.extraTax === "" || item.extraTax == null ? defaultExtraTax : Number(item.extraTax);
  const furtherTax = toNumber(item.furtherTax, 0);
  const fedPayable = toNumber(item.fedPayable, 0);
  const calculatedTotal =
    roundMoney(valueSalesExcludingST + salesTaxApplicable + (extraTax ?? 0) + furtherTax + fedPayable);
  const storedTotal = toNumber(item.totalValues, calculatedTotal);

  return {
    hsCode: toCleanStringValue(item.hsCode, ""),
    productDescription: toFbrProductDescription(item.productDescription),
    rate: toRateString(item.rate),
    uoM: toStringValue(item.uoM).trim(),
    quantity: toNumber(item.quantity, 0),
    totalValues: storedTotal,
    valueSalesExcludingST,
    fixedNotifiedValueOrRetailPrice: toNumber(item.fixedNotifiedValueOrRetailPrice, 0),
    salesTaxApplicable,
    salesTaxWithheldAtSource: toNumber(item.salesTaxWithheldAtSource, 0),
    ...(extraTax === undefined ? {} : { extraTax }),
    furtherTax,
    sroScheduleNo: toCleanStringValue(item.sroScheduleNo, ""),
    fedPayable,
    discount: toNumber(item.discount, 0),
    saleType,
    sroItemSerialNo: toCleanStringValue(item.sroItemSerialNo, ""),
  };
};

const buildFbrPayload = (invoice) => ({
  invoiceType: toCleanStringValue(invoice.invoiceType),
  invoiceDate: toDateOnly(invoice.invoiceDate),
  sellerNTNCNIC: normalizeRegistrationNumber(invoice.sellerNTNCNIC),
  sellerBusinessName: toCleanStringValue(invoice.sellerBusinessName, ""),
  sellerProvince: toCleanStringValue(invoice.sellerProvince, ""),
  sellerAddress: toCleanStringValue(invoice.sellerAddress, ""),
  buyerNTNCNIC: normalizeRegistrationNumber(invoice.buyerNTNCNIC),
  buyerBusinessName: toCleanStringValue(invoice.buyerBusinessName, ""),
  buyerProvince: toCleanStringValue(invoice.buyerProvince, ""),
  buyerAddress: toCleanStringValue(invoice.buyerAddress, ""),
  buyerRegistrationType: toCleanStringValue(invoice.buyerRegistrationType),
  invoiceRefNo: /^(debit|credit)\s+note$/i.test(toCleanStringValue(invoice.invoiceType, ""))
    ? toCleanStringValue(invoice.invoiceRefNo, "")
    : "",
  items: (invoice.items || []).map(buildFbrItem),
});

export const createInvoice = async (req, res) => {
  try {
    const invoiceData = { ...req.body };
    invoiceData.items = normalizeInvoicePetroleumLevies(invoiceData.items);
    const currentUserSellerId = getUserSellerId(req.user);

    if (req.user.role !== "admin") {
      if (!currentUserSellerId) {
        return res.status(400).json({
          success: false,
          error: "User is not assigned to any seller",
        });
      }
      invoiceData.sellerId = currentUserSellerId;
    } else if (!invoiceData.sellerId) {
      return res.status(400).json({
        success: false,
        error: "Seller is required for invoice creation",
      });
    } else {
      const assignedSeller = await Seller.findById(invoiceData.sellerId);
      if (!assignedSeller) {
        return res.status(404).json({ success: false, error: "Assigned seller not found" });
      }
      if (!assignedSeller.isActive) {
        return res.status(400).json({ success: false, error: "Assigned seller is inactive" });
      }
    }

    // Publication status and upstream receipts are controlled only by the server.
    delete invoiceData.isPublished;
    delete invoiceData.publishedAt;
    delete invoiceData.fbrResponse;
    delete invoiceData.invoiceNumber;
    delete invoiceData.fbrPostPending;
    const newInvoice = new Invoice(invoiceData);
    const savedInvoice = await newInvoice.save();

    res.status(201).json({
      success: true,
      message: "Invoice generated successfully",
      data: savedInvoice,
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message,
    });
  }
};

export const getAllInvoices = async (req, res) => {
  try {
    const query = {};
    const currentUserSellerId = getUserSellerId(req.user);

    if (req.user.role !== "admin") {
      if (!currentUserSellerId) {
        return res.status(400).json({ success: false, error: "User is not assigned to any seller" });
      }
      query.sellerId = currentUserSellerId;
    }

    const invoices = await Invoice.find(query).sort({ createdAt: -1 });
    res.status(200).json({ success: true, data: invoices });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export const getByIdInvoices = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Invoice ID format",
      });
    }

    const invoice = await Invoice.findById(id);

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found",
      });
    }

    const currentUserSellerId = getUserSellerId(req.user);
    if (req.user.role !== "admin") {
      if (!currentUserSellerId || invoice.sellerId.toString() !== currentUserSellerId) {
        return res.status(403).json({
          success: false,
          message: "Access denied - You can only view your seller's invoices",
        });
      }
    }

    res.status(200).json({
      success: true,
      data: invoice,
    });
  } catch (error) {
    console.error("Error fetching invoice:", error);
    res.status(500).json({
      success: false,
      error: "Internal Server Error",
    });
  }
};

export const updateInvoice = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: "Invalid invoice id" });
    }

    const invoice = await Invoice.findById(id);
    if (!invoice) {
      return res.status(404).json({ success: false, error: "Invoice not found" });
    }

    const currentUserSellerId = getUserSellerId(req.user);
    if (req.user.role !== "admin") {
      if (!currentUserSellerId || invoice.sellerId.toString() !== currentUserSellerId) {
        return res.status(403).json({
          success: false,
          error: "Access denied - You can only update your seller's invoices",
        });
      }
    }

    if (invoice.fbrPostPending) return res.status(409).json({ success: false, error: pendingMessage });
    if (invoice.isPublished) {
      return res.status(400).json({
        success: false,
        error: "Published invoice cannot be edited",
      });
    }

    const allowedFields = [
      "invoiceType",
      "invoiceDate",
      "sellerNTNCNIC",
      "sellerBusinessName",
      "sellerProvince",
      "sellerAddress",
      "buyerNTNCNIC",
      "buyerBusinessName",
      "buyerProvince",
      "buyerAddress",
      "buyerRegistrationType",
      "invoiceRefNo",
      "scenarioId",
      "items",
      "sellerId",
    ];

    const updates = {};
    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        updates[field] = req.body[field];
      }
    }

    if (req.user.role !== "admin") {
      updates.sellerId = currentUserSellerId;
    } else if (updates.sellerId) {
      const assignedSeller = await Seller.findById(updates.sellerId);
      if (!assignedSeller) {
        return res.status(404).json({ success: false, error: "Assigned seller not found" });
      }
      if (!assignedSeller.isActive) {
        return res.status(400).json({ success: false, error: "Assigned seller is inactive" });
      }
    }

    if (updates.items && (!Array.isArray(updates.items) || updates.items.length === 0)) {
      return res.status(400).json({ success: false, error: "At least one item is required" });
    }
    if (updates.items) {
      try {
        updates.items = normalizeInvoicePetroleumLevies(updates.items);
      } catch (validationError) {
        return res.status(400).json({ success: false, error: validationError.message });
      }
    }

    Object.assign(invoice, updates);
    invoice.$where = { ...editableInvoice, updatedAt: invoice.updatedAt };
    await invoice.save();

    return res.status(200).json({
      success: true,
      message: "Invoice updated successfully",
      data: invoice,
    });
  } catch (error) {
    if (error instanceof mongoose.Error.DocumentNotFoundError) {
      return res.status(409).json({ success: false, error: "The invoice changed. Reload it before saving." });
    }
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to update invoice",
    });
  }
};

export const deleteInvoice = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: "Invalid invoice id" });
    }

    const invoice = await Invoice.findById(id);
    if (!invoice) {
      return res.status(404).json({ success: false, error: "Invoice not found" });
    }

    const currentUserSellerId = getUserSellerId(req.user);
    if (req.user.role !== "admin") {
      if (!currentUserSellerId || invoice.sellerId.toString() !== currentUserSellerId) {
        return res.status(403).json({
          success: false,
          error: "Access denied - You can only delete your seller's invoices",
        });
      }
    }

    if (invoice.fbrPostPending) return res.status(409).json({ success: false, error: pendingMessage });
    const deleted = await Invoice.findOneAndDelete({
      _id: id, fbrPostPending: { $ne: true }, updatedAt: invoice.updatedAt,
      isPublished: invoice.isPublished ? true : { $ne: true },
    });
    if (!deleted) return res.status(409).json({ success: false, error: "The invoice changed. Reload it before deleting." });

    return res.status(200).json({
      success: true,
      message: invoice.isPublished
        ? "Published invoice deleted successfully"
        : "Invoice deleted successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to delete invoice",
    });
  }
};

export const publishInvoice = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: "Invalid invoice id" });
    }

    const invoice = await Invoice.findById(id);
    if (!invoice) {
      return res.status(404).json({ success: false, error: "Invoice not found" });
    }

    const currentUserSellerId = getUserSellerId(req.user);
    if (req.user.role !== "admin") {
      if (!currentUserSellerId || invoice.sellerId.toString() !== currentUserSellerId) {
        return res.status(403).json({
          success: false,
          error: "Access denied - You can only publish your seller's invoices",
        });
      }
    }

    if (invoice.fbrPostPending) return res.status(409).json({ success: false, error: pendingMessage, fbrPostPending: true });
    if (invoice.isPublished) {
      return res.status(400).json({ success: false, error: "Invoice is already published" });
    }
    if (req.body?.updatedAt && new Date(req.body.updatedAt).getTime() !== invoice.updatedAt?.getTime()) {
      return res.status(409).json({ success: false, error: "The invoice changed. Reload it before publishing." });
    }

    const seller = await Seller.findById(invoice.sellerId).select("+fbrToken");
    if (!seller) {
      return res.status(404).json({ success: false, error: "Seller not found for this invoice" });
    }
    if (!seller.isActive) {
      return res.status(400).json({ success: false, error: "Assigned seller is inactive" });
    }
    const fbrToken = cleanBearerToken(decryptToken(seller.fbrToken, tokenContext("Seller", seller._id, "fbrToken")));
    if (!fbrToken) {
      return res.status(400).json({ success: false, error: "FBR token not configured for assigned seller" });
    }

    const fbrPayload = buildFbrPayload(invoice);
    const payloadValidation = validateFbrPayloadPattern(fbrPayload);
    if (!payloadValidation.valid) {
      return res.status(422).json({
        success: false,
        error: payloadValidation.error,
        validationError: payloadValidation.error,
        requestPayload: fbrPayload,
      });
    }

    // Validate the exact production payload with FBR before attempting the
    // irreversible post operation. Validation requests are safe to retry when
    // the gateway returns a transient 5xx response.
    let fbrValidationResult;
    try {
      fbrValidationResult = await sendFbrRequest({
        endpoint: FBR_PRODUCTION_VALIDATE_ENDPOINT,
        token: fbrToken,
        payload: fbrPayload,
        maxAttempts: 2,
      });
    } catch (networkError) {
      const networkDetails = getNetworkErrorDetails(networkError);
      console.error("FBR validation network error:", networkDetails);
      return res.status(502).json({
        success: false,
        error: "Failed to reach FBR validation API from server",
        validationError: [networkDetails.message, networkDetails.code, networkDetails.cause]
          .filter(Boolean)
          .join(": "),
        networkError: networkDetails,
        phase: "validation",
        requestPayload: fbrPayload,
      });
    }

    const validationResponse = fbrValidationResult.response;
    const validationBody = fbrValidationResult.body;
    const payloadResponseValidation = inspectFbrInvoiceResponse(
      validationResponse.ok,
      validationBody
    );

    if (!payloadResponseValidation.valid) {
      const gatewayFailure = FBR_TRANSIENT_STATUSES.has(validationResponse.status) && !payloadResponseValidation.malformed;
      return res.status(gatewayFailure ? 502 : validationResponse.ok || payloadResponseValidation.malformed ? 422 : validationResponse.status).json({
        success: false,
        error: gatewayFailure
          ? "FBR validation gateway is temporarily unavailable"
          : payloadResponseValidation.error,
        validationError: gatewayFailure
          ? `FBR returned HTTP ${validationResponse.status} while validating the payload`
          : payloadResponseValidation.error,
        phase: "validation",
        fbrHttpStatus: validationResponse.status,
        attempts: fbrValidationResult.attempt,
        requestPayload: fbrPayload,
        fbrResponse: validationBody,
      });
    }

    // Claim the validated revision before POST. An unknown result keeps the claim.
    const claimed = await Invoice.updateOne(
      { _id: invoice._id, updatedAt: invoice.updatedAt, ...editableInvoice },
      { $set: { fbrPostPending: true } }
    );
    if (!claimed.matchedCount) {
      return res.status(409).json({ success: false, error: "The invoice changed or is already being submitted. Reload it before publishing." });
    }

    const pendingFilter = { _id: invoice._id, fbrPostPending: true };
    let fbrPublishResult;
    try {
      fbrPublishResult = await sendFbrRequest({
        endpoint: FBR_PRODUCTION_POST_ENDPOINT,
        token: fbrToken,
        payload: fbrPayload,
      });
      const { response, body } = fbrPublishResult;
      const result = inspectFbrInvoiceResponse(response.ok, body, true);
      if (!result.valid) {
        const saved = await Invoice.updateOne(pendingFilter, { $set: { fbrPostPending: !result.rejected, fbrResponse: body } });
        if (!saved.matchedCount) throw new Error("FBR rejection could not be recorded");
        return res.status(result.rejected ? 422 : 502).json({
          success: false,
          error: result.rejected ? result.error : pendingMessage,
          phase: "publish",
          payloadValidated: true,
          fbrPostPending: !result.rejected,
          fbrHttpStatus: response.status,
          requestPayload: fbrPayload,
          fbrResponse: body,
        });
      }

      const data = await Invoice.findOneAndUpdate(pendingFilter, { $set: {
        isPublished: true,
        fbrPostPending: false,
        publishedAt: new Date(),
        fbrResponse: body,
        invoiceNumber: result.invoiceNumber,
      } }, { new: true });
      if (!data) throw new Error("FBR receipt could not be stored");
      await audit(req, "invoice.fbr.accepted", data._id);

      return res.status(200).json({
        success: true,
        message: body.message || "Invoice published successfully",
        data,
        requestPayload: fbrPayload,
        fbrResponse: body,
      });
    } catch (error) {
      console.error("FBR publication incomplete:", getNetworkErrorDetails(error));
      return res.status(502).json({
        success: false,
        error: pendingMessage,
        phase: "publish",
        payloadValidated: true,
        fbrPostPending: true,
        requestPayload: fbrPayload,
        fbrResponse: fbrPublishResult?.body,
      });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to publish invoice",
    });
  }
};

export const getDashboardStats = async (req, res) => {
  try {
    const query = {};
    const currentUserSellerId = getUserSellerId(req.user);

    if (req.user.role !== "admin") {
      if (!currentUserSellerId) {
        return res.status(400).json({ success: false, error: "User is not assigned to any seller" });
      }
      query.sellerId = currentUserSellerId;
    }

    const invoices = await Invoice.find(query).select(
      "items isPublished fbrPostPending invoiceNumber fbrResponse.invoiceNumber createdAt invoiceDate amount totalAmount grandTotal"
    );

    const isConfirmed = (invoice) => invoice.isPublished && !invoice.fbrPostPending &&
      Boolean(invoice.invoiceNumber || invoice.fbrResponse?.invoiceNumber);
    const totalInvoices = invoices.length;
    const publishedInvoices = invoices.filter(isConfirmed).length;
    const unpublishedInvoices = totalInvoices - publishedInvoices;
    const totalRevenue = invoices.reduce((sum, invoice) => sum + getInvoiceTotal(invoice), 0);

    const monthlyMap = new Map();
    const monthKeys = [];
    const monthFormatter = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric" });

    const now = new Date();
    for (let i = 5; i >= 0; i -= 1) {
      const monthDate = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const monthKey = `${monthDate.getFullYear()}-${String(monthDate.getMonth() + 1).padStart(2, "0")}`;
      monthKeys.push(monthKey);
      monthlyMap.set(monthKey, { month: monthFormatter.format(monthDate), revenue: 0, published: 0, total: 0 });
    }

    invoices.forEach((invoice) => {
      let date = null;
      if (invoice.invoiceDate) {
        const parsedInvoiceDate = new Date(invoice.invoiceDate);
        if (!Number.isNaN(parsedInvoiceDate.getTime())) {
          date = parsedInvoiceDate;
        }
      }
      if (!date) {
        date = invoice.createdAt ? new Date(invoice.createdAt) : new Date();
      }

      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      if (!monthlyMap.has(monthKey)) return;

      const revenue = getInvoiceTotal(invoice);
      const current = monthlyMap.get(monthKey);
      current.revenue += revenue;
      current.total += 1;
      if (isConfirmed(invoice)) current.published += 1;
    });

    const revenueSeries = monthKeys.map((key) => {
      const value = monthlyMap.get(key);
      return {
        month: value.month,
        revenue: Number(value.revenue.toFixed(2)),
        published: value.published,
        total: value.total,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        totalInvoices,
        publishedInvoices,
        unpublishedInvoices,
        totalRevenue: Number(totalRevenue.toFixed(2)),
        revenueSeries,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

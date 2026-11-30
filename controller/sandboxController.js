import { decryptToken, tokenContext } from "../security/tokenVault.js";
import { audit } from "../security/audit.js";
import mongoose from "mongoose";
import SandboxBuyer from "../models/sandboxBuyer.js";
import SandboxSeller from "../models/sandboxSeller.js";
import { getSandboxScenario, sandboxScenarios } from "../config/sandboxScenarios.js";
import { sandboxScenarioProfiles } from "../config/sandboxScenarioProfiles.js";
import { inspectFbrInvoiceResponse } from "../services/fbrInvoiceResponse.js";
import { buildSandboxPayload, isRegistrationNumber, normalizeRegistrationNumber, SandboxInvoiceError } from "../services/sandboxInvoice.js";

const SANDBOX_ENDPOINTS = {
  validate: "https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata_sb",
  post: "https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb",
};

const cleanToken = (value) =>
  String(value || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();

const parseResponseBody = async (response) => {
  const rawBody = await response.text();
  try {
    return JSON.parse(rawBody);
  } catch {
    try {
      return JSON.parse(rawBody.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      return { raw: rawBody };
    }
  }
};

const serializeSeller = (seller) => ({
  _id: String(seller._id),
  sellerNTNCNIC: seller.sellerNTNCNIC,
  sellerBusinessName: seller.sellerBusinessName,
  sellerProvince: seller.sellerProvince,
  sellerAddress: seller.sellerAddress,
  hasSandboxToken: Boolean(seller.sandboxToken),
  isAssigned: Boolean(seller.isAssigned),
  scenarioResults: seller.scenarioResults || [],
  createdAt: seller.createdAt,
  updatedAt: seller.updatedAt,
});

const validateSellerFields = (body) => {
  const sellerNTNCNIC = normalizeRegistrationNumber(body.sellerNTNCNIC);
  if (!isRegistrationNumber(sellerNTNCNIC)) return { error: "Enter a valid seller NTN/CNIC" };

  const fields = {
    sellerNTNCNIC,
    sellerBusinessName: String(body.sellerBusinessName || "").trim(),
    sellerProvince: String(body.sellerProvince || "").trim(),
    sellerAddress: String(body.sellerAddress || "").trim(),
  };
  if (!fields.sellerBusinessName || !fields.sellerProvince || !fields.sellerAddress) {
    return { error: "All sandbox seller fields are required" };
  }
  return { fields };
};

const validateBuyerFields = (body) => {
  const buyerNTNCNIC = normalizeRegistrationNumber(body.buyerNTNCNIC);
  if (!isRegistrationNumber(buyerNTNCNIC)) {
    return { error: "Sandbox buyer NTN/CNIC must contain 7 digits, 13 digits, or a letter followed by 6 digits" };
  }

  const fields = {
    buyerNTNCNIC,
    buyerBusinessName: String(body.buyerBusinessName || "").trim(),
    buyerProvince: String(body.buyerProvince || "").trim(),
    buyerAddress: String(body.buyerAddress || "").trim(),
    buyerRegistrationType: String(body.buyerRegistrationType || "").trim(),
    invoiceRefNo: String(body.invoiceRefNo || "").trim(),
  };
  if (!fields.buyerBusinessName || !fields.buyerProvince || !fields.buyerAddress) {
    return { error: "All sandbox buyer fields except invoice reference number are required" };
  }
  if (!["Registered", "Unregistered"].includes(fields.buyerRegistrationType)) {
    return { error: "Sandbox buyer registration type must be Registered or Unregistered" };
  }
  return { fields };
};

export const getSandboxScenarios = async (_req, res) =>
  res.status(200).json({ success: true, data: sandboxScenarios, profiles: sandboxScenarioProfiles });

export const getSandboxSellers = async (_req, res) => {
  const sellers = await SandboxSeller.find()
    .select("+sandboxToken")
    .sort({ createdAt: -1 });
  return res.status(200).json({ success: true, data: sellers.map(serializeSeller) });
};

export const createSandboxSeller = async (req, res) => {
  try {
    const validation = validateSellerFields(req.body);
    if (validation.error) return res.status(400).json({ success: false, error: validation.error });

    const sandboxToken = cleanToken(req.body.sandboxToken);
    if (!sandboxToken) return res.status(400).json({ success: false, error: "Sandbox token is required" });

    const existing = await SandboxSeller.findOne({ sellerNTNCNIC: validation.fields.sellerNTNCNIC });
    if (existing) {
      return res.status(409).json({ success: false, error: "A sandbox seller with this NTN/CNIC already exists" });
    }

    const seller = await SandboxSeller.create({
      ...validation.fields,
      sandboxToken,
      isAssigned: true,
      createdBy: req.user._id,
    });
    await audit(req, "sandbox.token.created", seller._id);
    const savedSeller = await SandboxSeller.findById(seller._id).select("+sandboxToken");
    return res.status(201).json({
      success: true,
      message: "Sandbox seller assigned successfully",
      data: serializeSeller(savedSeller),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Sandbox operation failed",
    });
  }
};

export const updateSandboxSeller = async (req, res) => {
  try {
    const { sellerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(sellerId)) {
      return res.status(400).json({ success: false, error: "Invalid sandbox seller id" });
    }

    const seller = await SandboxSeller.findById(sellerId).select("+sandboxToken");
    if (!seller) return res.status(404).json({ success: false, error: "Sandbox seller not found" });

    const validation = validateSellerFields(req.body);
    if (validation.error) return res.status(400).json({ success: false, error: validation.error });

    const sandboxToken = cleanToken(req.body.sandboxToken);

    Object.assign(seller, validation.fields, {
      ...(sandboxToken ? { sandboxToken } : {}),
      isAssigned: true,
    });
    await seller.save();
    if (sandboxToken) await audit(req, "sandbox.token.replaced", seller._id);
    return res.status(200).json({
      success: true,
      message: "Sandbox seller assignment updated",
      data: serializeSeller(seller),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Sandbox operation failed",
    });
  }
};

export const deleteSandboxSeller = async (req, res) => {
  const { sellerId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(sellerId)) {
    return res.status(400).json({ success: false, error: "Invalid sandbox seller id" });
  }

  const deleted = await SandboxSeller.findByIdAndDelete(sellerId);
  if (!deleted) return res.status(404).json({ success: false, error: "Sandbox seller not found" });
  return res.status(200).json({ success: true, message: "Sandbox seller removed" });
};

const validateLegacyBuyerRoute = async (sellerId, res) => {
  if (sellerId === undefined) return true;
  if (!mongoose.Types.ObjectId.isValid(sellerId)) {
    res.status(400).json({ success: false, error: "Invalid sandbox seller id" });
    return false;
  }
  if (!await SandboxSeller.exists({ _id: sellerId })) {
    res.status(404).json({ success: false, error: "Sandbox seller not found" });
    return false;
  }
  return true;
};

const duplicateSandboxBuyerMessage = "This sandbox buyer is already saved in the shared list";

export const getSandboxBuyers = async (req, res) => {
  try {
    if (!await validateLegacyBuyerRoute(req.params.sellerId, res)) return;
    const buyers = await SandboxBuyer.find({}).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: buyers });
  } catch {
    return res.status(500).json({ success: false, error: "Unable to load sandbox buyers" });
  }
};

export const createSandboxBuyer = async (req, res) => {
  try {
    if (!await validateLegacyBuyerRoute(req.params.sellerId, res)) return;

    const validation = validateBuyerFields(req.body);
    if (validation.error) return res.status(400).json({ success: false, error: validation.error });

    const existing = await SandboxBuyer.exists({ buyerNTNCNIC: validation.fields.buyerNTNCNIC });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: duplicateSandboxBuyerMessage,
      });
    }

    const buyer = await SandboxBuyer.create({
      ...validation.fields,
      createdBy: req.user._id,
    });
    return res.status(201).json({
      success: true,
      message: "Sandbox buyer added successfully",
      data: buyer,
    });
  } catch (error) {
    const duplicate = error?.code === 11000;
    return res.status(duplicate ? 409 : 500).json({
      success: false,
      error: duplicate
        ? duplicateSandboxBuyerMessage
        : error.message,
    });
  }
};

export const updateSandboxBuyer = async (req, res) => {
  try {
    const { buyerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(buyerId)) {
      return res.status(400).json({ success: false, error: "Invalid sandbox buyer id" });
    }

    const buyer = await SandboxBuyer.findById(buyerId);
    if (!buyer) return res.status(404).json({ success: false, error: "Sandbox buyer not found" });

    const validation = validateBuyerFields(req.body);
    if (validation.error) return res.status(400).json({ success: false, error: validation.error });

    if (buyer.buyerNTNCNIC !== validation.fields.buyerNTNCNIC) {
      const duplicate = await SandboxBuyer.exists({ buyerNTNCNIC: validation.fields.buyerNTNCNIC });
      if (duplicate) return res.status(409).json({ success: false, error: duplicateSandboxBuyerMessage });
      // Use the shared index slot for the new identity, including when a legacy record is edited.
      buyer.sellerId = undefined;
    }

    Object.assign(buyer, validation.fields);
    await buyer.save();
    return res.status(200).json({
      success: true,
      message: "Sandbox buyer updated successfully",
      data: buyer,
    });
  } catch (error) {
    const duplicate = error?.code === 11000;
    return res.status(duplicate ? 409 : 500).json({
      success: false,
      error: duplicate
        ? duplicateSandboxBuyerMessage
        : error.message,
    });
  }
};

export const deleteSandboxBuyer = async (req, res) => {
  const { buyerId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(buyerId)) {
    return res.status(400).json({ success: false, error: "Invalid sandbox buyer id" });
  }

  const deleted = await SandboxBuyer.findByIdAndDelete(buyerId);
  if (!deleted) return res.status(404).json({ success: false, error: "Sandbox buyer not found" });
  return res.status(200).json({ success: true, message: "Sandbox buyer removed" });
};

const gatewayUnavailable = (response, body) =>
  response.status >= 500 && !body?.Code && !body?.code && !body?.validationResponse;

const scenarioRejection = (scenarioId, response, error) => {
  const validation = response?.validationResponse;
  const items = Array.isArray(validation?.invoiceStatuses) ? validation.invoiceStatuses : [];
  const codes = [validation?.errorCode, ...items.map((status) => status?.errorCode)];
  if (scenarioId === "SN011" && codes.includes("0203")) {
    return `${error}. Check whether IRIS lists SN011 for this seller's Steel profile.`;
  }
  if (scenarioId === "SN025" && codes.includes("0093")) {
    return `${error} Use a seller whose registered Pharmaceuticals activity is eligible for SN025 in IRIS.`;
  }
  return error;
};

const requestSandboxInvoice = async (action, payload, token) => {
  const signal = AbortSignal.timeout(30000);
  const send = () => fetch(SANDBOX_ENDPOINTS[action], {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal,
  });
  let response = await send();
  let body = await parseResponseBody(response);
  if (action === "validate" && [502, 503, 504].includes(response.status) && gatewayUnavailable(response, body)) {
    response = await send();
    body = await parseResponseBody(response);
  }
  return { response, body };
};

export const runSandboxScenario = async (req, res) => {
  let phase = "validate";
  try {
    const { sellerId, scenarioId, action = "validate", buyer = {}, item = {} } = req.body;
    if (!mongoose.Types.ObjectId.isValid(sellerId)) {
      return res.status(400).json({ success: false, error: "Invalid sandbox seller id" });
    }

    const scenario = getSandboxScenario(scenarioId);
    if (!scenario) return res.status(400).json({ success: false, error: "Invalid sandbox scenario" });
    if (action !== "validate" && action !== "post") {
      return res.status(400).json({ success: false, error: "Invalid sandbox action" });
    }

    const seller = await SandboxSeller.findById(sellerId).select("+sandboxToken");
    if (!seller) return res.status(404).json({ success: false, error: "Sandbox seller not found" });
    if (!seller.isAssigned || !seller.sandboxToken) {
      return res.status(400).json({ success: false, error: "Assign the sandbox seller and token before running scenarios" });
    }

    const payload = buildSandboxPayload(seller, scenario, buyer ?? {}, item);
    const token = decryptToken(seller.sandboxToken, tokenContext("SandboxSeller", seller._id, "sandboxToken"));
    let { response, body } = await requestSandboxInvoice(phase, payload, token);
    let result = inspectFbrInvoiceResponse(response.ok, body);
    const validatedAt = result.valid ? new Date() : null;
    if (action === "post" && result.valid) {
      phase = "post";
      ({ response, body } = await requestSandboxInvoice(phase, payload, token));
      result = inspectFbrInvoiceResponse(response.ok, body, true);
    }

    const exchange = { phase, fbrHttpStatus: response.status, requestPayload: payload, fbrResponse: body };
    if (gatewayUnavailable(response, body)) {
      return res.status(502).json({
        success: false,
        ...exchange,
        error: phase === "validate"
          ? "FBR Sandbox validation is temporarily unavailable. Try validation again."
          : "FBR Sandbox did not confirm publication. Check the invoice in IRIS before publishing again.",
      });
    }
    if ([401, 403].includes(response.status)) {
      return res.status(422).json({
        success: false,
        ...exchange,
        error: "FBR rejected the Sandbox credentials. Check the seller's Sandbox token and IP whitelisting in IRIS.",
      });
    }

    const index = seller.scenarioResults.findIndex((entry) => entry.scenarioId === scenarioId);
    const previous = seller.scenarioResults[index];
    const cleared = phase === "post" && result.valid;
    const status = cleared || previous?.status === "Cleared" ? "Cleared" : result.valid ? "Valid" : "Failed";
    const storedResult = {
      scenarioId,
      status,
      lastResponse: body,
      validatedAt: validatedAt ?? previous?.validatedAt ?? null,
      clearedAt: cleared ? new Date() : previous?.clearedAt ?? null,
    };

    if (index >= 0) seller.scenarioResults[index] = storedResult;
    else seller.scenarioResults.push(storedResult);
    await seller.save();

    return res.status(result.valid ? 200 : 422).json({
      success: result.valid,
      status,
      sellerAssigned: seller.isAssigned,
      ...exchange,
      error: result.valid ? undefined : scenarioRejection(scenarioId, body, result.error),
    });
  } catch (error) {
    if (error instanceof SandboxInvoiceError) return res.status(400).json({ success: false, error: error.message });
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    const errorMessage = phase === "post"
      ? "FBR Sandbox did not confirm publication. Check the invoice in IRIS before publishing again."
      : timedOut ? "FBR Sandbox validation timed out" : "Sandbox request failed";
    return res.status(timedOut ? 504 : 500).json({
      success: false,
      error: errorMessage,
    });
  }
};

export const resetSandboxProgress = async (req, res) => {
  const { sellerId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(sellerId)) {
    return res.status(400).json({ success: false, error: "Invalid sandbox seller id" });
  }
  const result = await SandboxSeller.updateOne(
    { _id: sellerId },
    { $set: { scenarioResults: [] } }
  );
  if (!result.matchedCount) return res.status(404).json({ success: false, error: "Sandbox seller not found" });
  return res.status(200).json({ success: true, message: "Sandbox scenario progress reset" });
};

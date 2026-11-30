import express from "express";
import mongoose from "mongoose";
import Seller from "../models/seller.js";
import SandboxSeller from "../models/sandboxSeller.js";
import verifyUser from "../middleWare/authMiddleware.js";
import { requireAdmin } from "../middleWare/roleMiddleware.js";
import { decryptToken, tokenContext } from "../security/tokenVault.js";

// Client input can choose only these read-only operations, never an upstream host or arbitrary path.
const endpoints = {
  provinces: ["v1/provinces", []],
  itemdesccode: ["v1/itemdesccode", []],
  transtypecode: ["v1/transtypecode", []],
  HS_UOM: ["v2/HS_UOM", ["hs_code", "annexure_id"]],
  SaleTypeToRate: ["v2/SaleTypeToRate", ["date", "transTypeId", "originationSupplier"]],
  SroSchedule: ["v1/SroSchedule", ["rate_id", "date", "origination_supplier_csv"]],
  SROItem: ["v2/SROItem", ["date", "sro_id"]],
};
const provinceParameters = {
  SaleTypeToRate: "originationSupplier",
  SroSchedule: "origination_supplier_csv",
};
const provinceKey = (name) => String(name ?? "").toLowerCase()
  .replace(/[^a-z0-9]/g, "")
  .replace(/^islamabad(?:capitalterritory)?$/, "capitalterritory");
const referenceUrl = (path) => new URL(`https://gw.fbr.gov.pk/pdi/${path}`);
const fetchReference = (fetchImpl, url, token) => fetchImpl(url, {
  headers: { Authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(15000),
  redirect: "error",
});

export const createReferenceRouter = ({ fetchImpl = fetch, sandbox = false } = {}) => {
  const router = express.Router();
  router.use(verifyUser);
  if (sandbox) router.use(requireAdmin);

  const loadReference = async (url, token) => {
    const response = await fetchReference(fetchImpl, url, token);
    if (!sandbox || ![502, 503, 504].includes(response.status)) return response;
    await response.body?.cancel();
    return fetchReference(fetchImpl, url, token);
  };

  const checkTokenStatus = async (req, res) => {
    const { sellerId } = req.query;
    if (typeof sellerId !== "string" || !mongoose.Types.ObjectId.isValid(sellerId)) {
      return res.status(400).json({ success: false, error: "Select a seller" });
    }
    const sendStatus = (status) => res.set("Cache-Control", "no-store").json({ success: true, status });
    try {
      const seller = await Seller.findById(sellerId).select("+fbrToken");
      if (!seller) return res.status(404).json({ success: false, error: "Seller not found" });
      if (!seller.isActive) return sendStatus("seller-inactive");
      if (!seller.fbrToken) return sendStatus("missing");

      let token;
      try {
        token = decryptToken(seller.fbrToken, tokenContext("Seller", seller._id, "fbrToken"));
      } catch {
        return sendStatus("unreadable");
      }

      // Probe FBR's authenticated, read-only reference API.
      const upstream = await fetchReference(fetchImpl, referenceUrl(endpoints.provinces[0]), token);
      if ([401, 403].includes(upstream.status)) return sendStatus("rejected");
      if (!upstream.ok) return sendStatus("unavailable");
      const body = await upstream.json();
      const provinces = Array.isArray(body) ? body : body?.data;
      const valid = Array.isArray(provinces) && provinces.some((province) =>
        typeof province?.stateProvinceDesc === "string" && province.stateProvinceCode != null
      );
      return sendStatus(valid ? "active" : "unavailable");
    } catch {
      return sendStatus("unavailable");
    }
  };
  if (!sandbox) router.get("/token-status", requireAdmin, checkTokenStatus);
  router.get("/:operation", async (req, res) => {
    const entry = Object.hasOwn(endpoints, req.params.operation) ? endpoints[req.params.operation] : null;
    if (!entry) return res.status(404).json({ success: false, error: "Unknown reference operation" });
    const [path, allowed] = entry;
    for (const [key, value] of Object.entries(req.query)) {
      if (![...allowed, "sellerId"].includes(key) || typeof value !== "string" || value.length > 120) {
        return res.status(400).json({ success: false, error: "Invalid reference query" });
      }
    }
    const assignedId = String(req.user.sellerId?._id || req.user.sellerId || "");
    const sellerId = req.user.role === "admin" ? req.query.sellerId : assignedId;
    if (!mongoose.Types.ObjectId.isValid(sellerId)) return res.status(400).json({ success: false, error: "Select a seller" });
    if (req.user.role !== "admin" && req.query.sellerId && req.query.sellerId !== assignedId) {
      return res.status(403).json({ success: false, error: "Access denied" });
    }
    try {
      const tokenField = sandbox ? "sandboxToken" : "fbrToken";
      const sellerModel = sandbox ? SandboxSeller : Seller;
      const seller = await sellerModel.findById(sellerId).select(`+${tokenField}`);
      if (!seller?.[sandbox ? "isAssigned" : "isActive"]) {
        return res.status(403).json({ success: false, error: sandbox ? "Assign a sandbox seller first" : "Active seller required" });
      }
      const token = decryptToken(seller[tokenField], tokenContext(sellerModel.modelName, seller._id, tokenField));
      const url = referenceUrl(path);
      for (const key of allowed) if (req.query[key] !== undefined) url.searchParams.set(key, req.query[key]);
      const provinceParameter = provinceParameters[req.params.operation];
      if (provinceParameter) {
        const response = await loadReference(referenceUrl(endpoints.provinces[0]), token);
        if (!response.ok) return res.status(502).json({ success: false, error: "FBR province lookup failed" });
        const body = await response.json();
        const provinces = Array.isArray(body) ? body : body?.data;
        const province = Array.isArray(provinces) && provinces.find((entry) =>
          provinceKey(entry?.stateProvinceDesc) === provinceKey(seller.sellerProvince)
        );
        const code = String(province?.stateProvinceCode ?? "");
        if (!/^\d+$/.test(code)) {
          return res.status(422).json({ success: false, error: "The seller province does not match FBR's province list" });
        }
        url.searchParams.set(provinceParameter, code);
      }
      const upstream = await loadReference(url, token);
      if (!upstream.ok) return res.status(502).json({ success: false, error: "FBR reference request failed" });
      const body = await upstream.json();
      // Do not forward upstream headers, credentials, or arbitrary diagnostic objects.
      const data = Array.isArray(body) ? body : body?.data;
      if (!Array.isArray(data)) return res.status(502).json({ success: false, error: "Invalid FBR reference response" });
      res.set("Cache-Control", "no-store");
      return res.json(data);
    } catch {
      return res.status(502).json({ success: false, error: "Unable to load FBR reference data. Check server token configuration." });
    }
  });
  return router;
};
export default createReferenceRouter();

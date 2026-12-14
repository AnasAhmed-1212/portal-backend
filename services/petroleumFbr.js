import { cleanFbrText, toFbrProductDescription } from "./fbrInvoiceFields.js";
import { inspectFbrInvoiceResponse } from "./fbrInvoiceResponse.js";

// FBR DI v1.12: https://download1.fbr.gov.pk/Docs/20257301172130815TechnicalDocumentationforDIAPIV1.12.pdf
// Scenario IDs belong to sandbox payloads; this service sends production invoices.
const fail = (message) => { const error = new Error(message); error.status = 400; throw error; };
const text = (value, name, required = true) => {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || value.length > 1000 || (required && !value.trim())) fail(`${name} must be ${required ? "a non-empty" : "a"} string`);
  return value.trim();
};
const number = (value, name, optional = false) => {
  if (value === undefined && optional) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(`${name} must be a non-negative number`);
  return value;
};
const registration = (value, name, required = true) => {
  const result = text(value, name, required).replace(/[\s-]/g, "").toUpperCase();
  if ((!result && required) || (result && !/^(?:\d{7}|\d{13}|[A-Z]\d{6})$/.test(result))) fail(`${name} must be a valid NTN or CNIC`);
  return result;
};

const levyOptions = ["No Levy", "Direct Sale", "Retail Sale", "Differential"];
const legacyLevyOptions = ["quantity", "value"];

export const normalizePetroleumPayload = (input, seller, { forFbr = false } = {}) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Upload one invoice JSON object");
  const sellerNTNCNIC = registration(seller.sellerNTNCNIC, "Seller NTN/CNIC");
  if (input.sellerNTNCNIC !== undefined && registration(input.sellerNTNCNIC, "sellerNTNCNIC") !== sellerNTNCNIC) fail("The uploaded seller NTN/CNIC does not match the selected seller");
  const sellerDetails = forFbr ? input : seller;
  const partyText = (value, name) => text(
    forFbr && typeof value === "string" ? cleanFbrText(value).replaceAll('"', "'") : value,
    name,
  );
  if (input.scenarioId !== undefined && input.scenarioId !== "SN012") fail("Petroleum invoices use scenario SN012");
  if (!["Sale Invoice", "Debit Note"].includes(input.invoiceType)) fail("Invoice type must be Sale Invoice or Debit Note");
  const date = text(input.invoiceDate, "invoiceDate");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) fail("Invoice date must be a valid yyyy-MM-dd date");
  if (!["Registered", "Unregistered"].includes(input.buyerRegistrationType)) fail("Choose Registered or Unregistered for the buyer");
  const ref = forFbr && input.invoiceType === "Sale Invoice" ? "" : text(input.invoiceRefNo, "invoiceRefNo", false);
  if (input.invoiceType === "Debit Note" && !ref) fail("Debit notes require the original FBR invoice reference");
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) fail("An invoice must contain between 1 and 100 items");
  const items = input.items.map((item, index) => {
    const prefix = `Item ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`${prefix} must be an object`);
    if (item.saleType !== "Petroleum Products") fail(`${prefix}: saleType must be Petroleum Products`);
    const hsCode = text(item.hsCode, `${prefix} HS code`);
    if (!/^\d{4}\.\d{4}$/.test(hsCode)) fail(`${prefix}: HS code must use 0000.0000 format`);
    const quantity = number(item.quantity, `${prefix} quantity`);
    if (!quantity) fail(`${prefix}: quantity must be greater than zero`);
    const description = forFbr && typeof item.productDescription === "string"
      ? toFbrProductDescription(item.productDescription)
      : item.productDescription;
    const extraTax = item.extraTax === "" ? 0 : number(item.extraTax, `${prefix} extra tax`, true);
    const result = {
      hsCode, productDescription: text(description, `${prefix} description`),
      rate: text(item.rate, `${prefix} rate`), uoM: text(item.uoM, `${prefix} unit`), quantity,
      totalValues: number(item.totalValues, `${prefix} total value`),
      valueSalesExcludingST: number(item.valueSalesExcludingST, `${prefix} value excluding sales tax`),
      salesTaxApplicable: number(item.salesTaxApplicable, `${prefix} sales tax`),
      extraTax: !forFbr && item.extraTax === "" ? "" : extraTax,
      sroScheduleNo: text(item.sroScheduleNo, `${prefix} SRO schedule`, false),
      sroItemSerialNo: text(item.sroItemSerialNo, `${prefix} SRO item`, false),
      saleType: "Petroleum Products",
    };
    for (const key of ["salesTaxWithheldAtSource", "furtherTax", "fedPayable", "discount"]) result[key] = number(item[key], `${prefix} ${key}`, true);
    const levy = item.petroleumLevyOn;
    const levyText = typeof levy === "string" ? levy.trim().toLowerCase() : "";
    const levyOption = levyOptions.find((option) => option.toLowerCase() === levyText);
    if (forFbr && (!levyOption || levy !== levyOption)) {
      fail(`${prefix}: select the Petroleum Levy Rate (No Levy, Direct Sale, Retail Sale, or Differential) and save the invoice.`);
    }
    if (levyOption) {
      result.petroleumLevyOn = levyOption;
    } else if (legacyLevyOptions.includes(levyText)) {
      result.petroleumLevyOn = levy.trim();
    } else if (typeof levy === "number") {
      result.petroleumLevyOn = number(levy, `${prefix} petroleum levy`);
    } else if (levy != null && (typeof levy !== "string" || levyText)) {
      fail(`${prefix}: Petroleum Levy Rate must be No Levy, Direct Sale, Retail Sale, or Differential.`);
    }
    const fixedPrice = item.fixedNotifiedValueOrRetailPrice;
    if (fixedPrice == null || fixedPrice === "") {
      if (forFbr) fail(`${prefix}: enter the Fixed / Notified Value or Retail Price and save the invoice. Enter 0 when this field does not apply.`);
    } else {
      result.fixedNotifiedValueOrRetailPrice = number(fixedPrice, `${prefix} Fixed / Notified Value or Retail Price`);
    }
    return result;
  });
  return {
    invoiceType: input.invoiceType, invoiceDate: date, sellerNTNCNIC,
    sellerBusinessName: partyText(sellerDetails.sellerBusinessName, "Seller business name"),
    sellerProvince: text(sellerDetails.sellerProvince, "Seller province"), sellerAddress: partyText(sellerDetails.sellerAddress, "Seller address"),
    buyerNTNCNIC: registration(input.buyerNTNCNIC, "Buyer NTN/CNIC", input.buyerRegistrationType === "Registered"),
    buyerBusinessName: partyText(input.buyerBusinessName, "Buyer business name"),
    buyerProvince: text(input.buyerProvince, "Buyer province"), buyerAddress: partyText(input.buyerAddress, "Buyer address"),
    buyerRegistrationType: input.buyerRegistrationType, invoiceRefNo: ref, items,
  };
};

export const inspectPetroleumResponse = (httpOk, body, publishing = false) => {
  const validation = body?.validationResponse;
  const statuses = validation?.invoiceStatuses;
  const hasError = (entry) => Boolean(entry?.error || entry?.errorCode || (entry?.status && entry.status !== "Valid"));
  const valid = httpOk && body && !Array.isArray(body) && body.success !== false && !body.error &&
    (body.statusCode === undefined || body.statusCode === "00") &&
    !(Array.isArray(body.errors) && body.errors.length) && validation?.statusCode === "00" && !hasError(validation) &&
    (!statuses || (Array.isArray(statuses) && statuses.every((item) => item.statusCode === "00" && !hasError(item))));
  const { invoiceNumber, malformed, error: gatewayError } = inspectFbrInvoiceResponse(httpOk, body, publishing);
  const fixedPriceStatus = Array.isArray(statuses) ? statuses.find((item) => item?.errorCode === "0090") : undefined;
  const fixedPriceError = fixedPriceStatus || validation?.errorCode === "0090"
    ? `${/^\d+$/.test(fixedPriceStatus?.itemSNo) ? `Item ${fixedPriceStatus.itemSNo}: ` : ""}FBR requests a Fixed / Notified Value or Retail Price (0090). Enter the applicable amount, or verify the item's HS code and sale type in IRIS if no amount applies.`
    : "";
  return { valid: Boolean(valid && !malformed && (!publishing || invoiceNumber)), invoiceNumber, malformed,
    error: malformed ? gatewayError : fixedPriceError || validation?.error || (Array.isArray(statuses) ? statuses.find(hasError)?.error : "") || body?.error || "FBR did not confirm acceptance of this invoice" };
};

export const requestPetroleumFbr = async (operation, token, payload, fetchImpl = fetch) => {
  const base = (process.env.FBR_API_BASE_URL || "https://gw.fbr.gov.pk/di_data/v1/di").replace(/\/+$/, "");
  const endpoint = operation === "publish" ? "postinvoicedata" : "validateinvoicedata";
  // No automatic retry: publishing may succeed at FBR even if the connection fails afterwards.
  const response = await fetchImpl(`${base}/${endpoint}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30000), redirect: "error",
  });
  let body;
  try { body = await response.json(); } catch { body = null; }
  if (body) body = JSON.parse(JSON.stringify(body).split(token).join("[redacted]"));
  return { ...inspectPetroleumResponse(response.ok, body, operation === "publish"), body, httpStatus: response.status };
};

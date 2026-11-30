import { calculateLineTax, cleanFbrText, roundMoney, toFbrProductDescription } from "./fbrInvoiceFields.js";

export class SandboxInvoiceError extends Error {}

export const sandboxInvoiceDate = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

export const normalizeRegistrationNumber = (value) =>
  String(value ?? "").trim().replace(/[\s-]/g, "").toUpperCase();

const registrationNumber = /^(?:\d{7}|\d{13}|[A-Z]\d{6})$/;
export const isRegistrationNumber = (number) => registrationNumber.test(number);

const requiredText = (value, field) => {
  const text = cleanFbrText(value);
  if (!text) throw new SandboxInvoiceError(`${field} is required`);
  return text;
};

const decimal = (value, field, fallback = 0) => {
  if (value == null || value === "") return fallback;
  const validType = typeof value === "number" ||
    (typeof value === "string" && /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()));
  const number = validType ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 0) {
    throw new SandboxInvoiceError(`${field} must be a non-negative number`);
  }
  return number;
};

const salesTaxFor = (scenarioId, item) => {
  if (scenarioId === "SN017") {
    const rate = /^(\d+(?:\.\d+)?)% and Rs\.\s*(\d+(?:\.\d+)?) per Liter$/i.exec(item.rate);
    if (!rate) return null;
    const excise = item.quantity * Number(rate[2]);
    return roundMoney(excise + (item.valueSalesExcludingST + excise) * Number(rate[1]) / 100);
  }
  if (["SN021", "SN023"].includes(scenarioId)) {
    const rate = /^Rs\.\s*(\d+(?:\.\d+)?)$/i.exec(item.rate);
    return rate ? roundMoney(item.quantity * Number(rate[1])) : null;
  }
  return calculateLineTax(item);
};

export const buildSandboxPayload = (seller, scenario, buyer, changes, invoiceDate = sandboxInvoiceDate()) => {
  const buyerRegistrationType = buyer.buyerRegistrationType || scenario.buyerRegistrationType;
  if (!["Registered", "Unregistered"].includes(buyerRegistrationType)) {
    throw new SandboxInvoiceError("Select Registered or Unregistered for this buyer");
  }
  if (scenario.buyerRegistrationRequired && buyerRegistrationType !== scenario.buyerRegistrationType) {
    throw new SandboxInvoiceError(`Buyer registration for ${scenario.id} must be ${scenario.buyerRegistrationType}`);
  }
  const sellerNTNCNIC = normalizeRegistrationNumber(seller.sellerNTNCNIC);
  const buyerNTNCNIC = normalizeRegistrationNumber(buyer.buyerNTNCNIC);
  if (!isRegistrationNumber(sellerNTNCNIC)) throw new SandboxInvoiceError("Enter a valid seller NTN/CNIC");
  if ((buyerNTNCNIC || buyerRegistrationType === "Registered") && !isRegistrationNumber(buyerNTNCNIC)) {
    throw new SandboxInvoiceError("Buyer NTN/CNIC must contain 7 digits, 13 digits, or a letter followed by 6 digits");
  }

  const fields = { ...scenario.item, ...changes };
  const hsCode = cleanFbrText(fields.hsCode);
  if (!/^\d{4}\.\d{4}$/.test(hsCode)) throw new SandboxInvoiceError("Enter an FBR HS code in the format 0000.0000");
  const saleType = scenario.item.saleType;
  const item = {
    hsCode,
    productDescription: requiredText(toFbrProductDescription(fields.productDescription), "Product description"),
    rate: requiredText(fields.rate, "Rate"),
    uoM: requiredText(fields.uoM, "Unit of measure"),
    quantity: decimal(fields.quantity, "Quantity"),
    valueSalesExcludingST: decimal(fields.valueSalesExcludingST, "Sales value excluding tax"),
    fixedNotifiedValueOrRetailPrice: decimal(fields.fixedNotifiedValueOrRetailPrice, "Fixed or retail price"),
    salesTaxWithheldAtSource: decimal(fields.salesTaxWithheldAtSource, "Sales tax withheld at source"),
    extraTax: saleType === "Goods at Reduced Rate" ? "" : decimal(fields.extraTax, "Extra tax"),
    furtherTax: decimal(fields.furtherTax, "Further tax"),
    sroScheduleNo: cleanFbrText(fields.sroScheduleNo),
    fedPayable: decimal(fields.fedPayable, "FED payable"),
    discount: decimal(fields.discount, "Discount"),
    saleType,
    sroItemSerialNo: cleanFbrText(fields.sroItemSerialNo),
  };
  if (saleType === "3rd Schedule Goods" && (!item.valueSalesExcludingST || !item.fixedNotifiedValueOrRetailPrice)) {
    throw new SandboxInvoiceError("Third Schedule goods require a positive sales value and fixed or retail price");
  }
  if (saleType === "Petroleum Products") {
    const levy = requiredText(fields.petroleumLevyOn, "Petroleum Levy On");
    item.petroleumLevyOn = /^(?:0(?:\.0+)?|no levy)$/i.test(levy) ? "No Levy" : levy;
  }

  const calculatedTax = salesTaxFor(scenario.id, item);
  item.salesTaxApplicable = decimal(fields.salesTaxApplicable, "Sales tax applicable", calculatedTax);
  if (item.salesTaxApplicable == null || !Number.isFinite(item.salesTaxApplicable)) {
    throw new SandboxInvoiceError("Enter the applicable sales tax amount for this rate");
  }
  item.totalValues = decimal(fields.totalValues, "Total value", roundMoney(
    item.valueSalesExcludingST + item.salesTaxApplicable + Number(item.extraTax) + item.furtherTax + item.fedPayable
  ));
  if (!Number.isFinite(item.totalValues)) throw new SandboxInvoiceError("The calculated total exceeds the supported numeric range");

  return {
    invoiceType: "Sale Invoice",
    invoiceDate,
    sellerNTNCNIC,
    sellerBusinessName: requiredText(seller.sellerBusinessName, "Seller business name"),
    sellerProvince: requiredText(seller.sellerProvince, "Seller province"),
    sellerAddress: requiredText(seller.sellerAddress, "Seller address"),
    buyerNTNCNIC,
    buyerBusinessName: requiredText(buyer.buyerBusinessName, "Buyer business name"),
    buyerProvince: requiredText(buyer.buyerProvince, "Buyer province"),
    buyerAddress: requiredText(buyer.buyerAddress, "Buyer address"),
    buyerRegistrationType,
    invoiceRefNo: "",
    scenarioId: scenario.id,
    items: [item],
  };
};

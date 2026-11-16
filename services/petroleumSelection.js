import mongoose from "mongoose";
import { normalizePetroleumPayload } from "./petroleumFbr.js";

const fail = (message) => { const error = new Error(message); error.status = 400; throw error; };
const money = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const amount = (value, name) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(`${name} must be a non-negative number`);
  return value;
};
const rateDescription = (value) => {
  const rate = String(value).trim();
  if (/^exempt%?$/i.test(rate)) return "Exempt";
  return /^\d+(?:\.\d+)?$/.test(rate) ? `${rate}%` : rate;
};
const percent = (value) => {
  if (/^exempt$/i.test(value)) return 0;
  const match = /^(\d+(?:\.\d+)?)%$/.exec(value);
  return match ? Number(match[1]) : null;
};

// Keep catalogue links outside the DI JSON. Saved payloads remain historical snapshots.
export const resolvePetroleumSelection = async ({ input, seller, buyerId, itemLinks, BuyerModel, ItemModel }) => {
  if (!input || typeof input !== "object" || !Array.isArray(input.items) || !input.items.length || input.items.length > 100) fail("Provide an invoice with 1–100 items");
  let source = { ...input };
  let selectedBuyerId = null;
  if (buyerId) {
    if (!mongoose.Types.ObjectId.isValid(buyerId)) fail("Invalid buyer selection");
    const buyer = await BuyerModel.findOne({ _id: buyerId, sellerId: seller._id });
    if (!buyer) fail("The selected buyer does not belong to this seller or no longer exists");
    selectedBuyerId = buyer._id;
    source = { ...source, buyerNTNCNIC: buyer.ntnNumber || "", buyerBusinessName: buyer.buyerBusinessName,
      buyerProvince: buyer.province, buyerAddress: buyer.address, buyerRegistrationType: buyer.registrationType };
  }
  const links = itemLinks ?? [];
  if (!Array.isArray(links) || (links.length && links.length !== input.items.length)) fail("Item selections must match the invoice rows");
  const savedLinks = [];
  source.items = await Promise.all(input.items.map(async (item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`Item ${index + 1} must be an object`);
    const link = links[index];
    if (!link || typeof link !== "object" || Array.isArray(link)) {
      if (link != null) fail("Invalid item selection");
      savedLinks[index] = { itemId: null, unitPrice: null };
      return item;
    }
    if (!link.itemId) {
      savedLinks[index] = { itemId: null, unitPrice: link.unitPrice == null ? null : amount(link.unitPrice, "Unit price") };
      return item;
    }
    if (!mongoose.Types.ObjectId.isValid(link.itemId)) fail("Invalid item selection");
    const product = await ItemModel.findOne({ _id: link.itemId, sellerId: seller._id });
    if (!product) fail(`Item ${index + 1} does not belong to this seller or no longer exists`);
    if (String(product.itemSaleType).trim().toLowerCase() !== "petroleum products") fail(`Item ${index + 1} is not a petroleum product`);
    const unitPrice = amount(link.unitPrice ?? product.sellingPrice, "Unit price");
    const quantity = amount(item.quantity, "Quantity");
    const discount = amount(item.discount ?? 0, "Discount");
    if (discount > quantity * unitPrice) fail(`Item ${index + 1}: discount exceeds the line value`);
    const rate = rateDescription(product.taxRate);
    const taxPercent = percent(rate);
    const base = money(quantity * unitPrice - discount);
    const salesTax = taxPercent === null ? amount(item.salesTaxApplicable, "Sales tax amount") : money(base * taxPercent / 100);
    const extraTax = item.extraTax === "" ? "" : amount(item.extraTax ?? 0, "Extra tax");
    const furtherTax = amount(item.furtherTax ?? 0, "Further tax");
    const fedPayable = amount(item.fedPayable ?? 0, "FED payable");
    savedLinks[index] = { itemId: product._id, unitPrice };
    return { ...item, productDescription: item.productDescription || product.itemName,
      hsCode: product.hsCode, uoM: product.unitOfMeasurement, rate, saleType: "Petroleum Products",
      sroScheduleNo: product.sroSchedule || "", sroItemSerialNo: product.sroItem || "",
      quantity, discount, extraTax, furtherTax, fedPayable, valueSalesExcludingST: base, salesTaxApplicable: salesTax,
      totalValues: money(base + salesTax + Number(extraTax || 0) + furtherTax + fedPayable) };
  }));
  return { payload: normalizePetroleumPayload(source, seller), buyerId: selectedBuyerId, itemLinks: savedLinks };
};

import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { getSandboxScenario, sandboxScenarios } from "../config/sandboxScenarios.js";
import { runSandboxScenario } from "../controller/sandboxController.js";
import SandboxSeller from "../models/sandboxSeller.js";
import { encryptToken, tokenContext } from "../security/tokenVault.js";
import { buildSandboxPayload, sandboxInvoiceDate } from "../services/sandboxInvoice.js";

const seller = {
  _id: new mongoose.Types.ObjectId(),
  sellerNTNCNIC: "1234567",
  sellerBusinessName: "Sandbox Seller",
  sellerProvince: "Sindh",
  sellerAddress: "Karachi",
};
const buyer = {
  buyerNTNCNIC: "1234568",
  buyerBusinessName: "Sandbox Buyer",
  buyerProvince: "Sindh",
  buyerAddress: "Karachi",
  invoiceRefNo: "older-saved-reference",
};

const build = (id, changes, buyerChanges) =>
  buildSandboxPayload(seller, getSandboxScenario(id), { ...buyer, ...buyerChanges }, changes, "2026-12-01");

test("every FBR scenario uses its configured sale type and the expected invoice fields", () => {
  assert.equal(sandboxScenarios.length, 28);
  assert.equal(new Set(sandboxScenarios.map(({ id }) => id)).size, 28);
  for (const { id, transactionTypeId, item } of sandboxScenarios) {
    const invoice = build(id, { saleType: "Different sale type" });
    assert.ok(transactionTypeId > 0);
    assert.equal(invoice.scenarioId, id);
    assert.equal(invoice.invoiceRefNo, "");
    assert.equal(invoice.items[0].saleType, item.saleType);
    assert.equal(typeof invoice.items[0].totalValues, "number");
  }
  assert.equal(build("SN024").items[0].saleType, "Goods as per SRO.297(|)/2023");
  assert.equal(sandboxInvoiceDate(new Date("2026-11-30T20:00:00Z")), "2026-12-01");
});

test("sandbox validates numbers and uses the field types and rates confirmed by FBR", () => {
  for (const id of ["SN005", "SN028"]) assert.equal(build(id, { extraTax: 0 }).items[0].extraTax, "");
  assert.equal(build("SN001").items[0].extraTax, 0);
  assert.equal(build("SN012", { petroleumLevyOn: 0 }).items[0].petroleumLevyOn, "No Levy");
  assert.equal(build("SN017").items[0].salesTaxApplicable, 112.4);
  assert.equal(build("SN022", { quantity: "2" }).items[0].salesTaxApplicable, 138);
  assert.equal(build("SN001", { productDescription: 'Box of 2" clips' }).items[0].productDescription, "Box of 2 inch clips");
  assert.throws(() => build("SN008", { valueSalesExcludingST: 0 }), /positive sales value/);
  assert.throws(() => build("SN001", { quantity: "abc" }), /Quantity must be a non-negative number/);
  assert.throws(() => build("SN002", {}, { buyerRegistrationType: "Registered" }), /SN002 must be Unregistered/);
});

test("sandbox publishes only the validated payload and retains existing clearance after rejection", async (t) => {
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 64).toString("base64");
  t.after(() => {
    if (previousKey == null) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
  });
  const assigned = {
    ...seller,
    isAssigned: true,
    sandboxToken: encryptToken("test-token", tokenContext("SandboxSeller", seller._id, "sandboxToken")),
    scenarioResults: [],
    async save() {},
  };
  t.mock.method(SandboxSeller, "findById", () => ({ select: async () => assigned }));
  const validationResponse = { status: "Valid", statusCode: "00" };
  const invalid = { validationResponse: { status: "Invalid", statusCode: "01", errorCode: "0046", error: "Invalid rate" } };
  const calls = [];
  let failValidation = true;
  t.mock.method(globalThis, "fetch", async (url, { body, headers }) => {
    assert.equal(headers.Authorization, "Bearer test-token");
    calls.push({ url, body });
    if (url.endsWith("/validateinvoicedata_sb")) return Response.json(failValidation ? invalid : { validationResponse });
    assert.match(url, /\/postinvoicedata_sb$/);
    return Response.json({ invoiceNumber: "test-receipt", validationResponse });
  });
  const request = { body: { sellerId: seller._id, scenarioId: "SN001", action: "post", buyer } };
  const response = () => ({
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });

  const rejected = await runSandboxScenario(request, response());
  assert.equal(rejected.statusCode, 422);
  assert.equal(rejected.body.phase, "validate");
  assert.equal(calls.length, 1);
  failValidation = false;
  const posted = await runSandboxScenario(request, response());
  assert.equal(posted.body.status, "Cleared");
  assert.equal(calls.length, 3);
  assert.equal(calls[1].body, calls[2].body);
  failValidation = true;
  const rechecked = await runSandboxScenario({ body: { ...request.body, action: "validate" } }, response());
  assert.equal(rechecked.statusCode, 422);
  assert.equal(rechecked.body.status, "Cleared");
});

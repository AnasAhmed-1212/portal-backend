import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import User from "../models/user.js";
import Invoice from "../models/invoice1.js";
import PetroleumInvoice from "../models/petroleumInvoice.js";
import { encryptToken, tokenContext } from "../security/tokenVault.js";
import { normalizePetroleumPayload, inspectPetroleumResponse, requestPetroleumFbr } from "../services/petroleumFbr.js";
import { createPetroleumHandlers } from "../controller/petroleumInvoiceController.js";
import { resolvePetroleumSelection } from "../services/petroleumSelection.js";
import petroleumRouter from "../routes/petroleumInvoices.js";
import { updateUser, createUser, updateProfile } from "../controller/userController.js";
import { verify } from "../controller/authControl.js";

process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.JWT_KEY = randomBytes(32).toString("hex");
const id = new mongoose.Types.ObjectId().toString();
const sellerId = new mongoose.Types.ObjectId().toString();
const otherSellerId = new mongoose.Types.ObjectId().toString();
const userId = new mongoose.Types.ObjectId().toString();
const seller = { _id: sellerId, isActive: true, sellerNTNCNIC: "7654321", sellerBusinessName: "Logic Layer Pvt Ltd", sellerProvince: "Sindh", sellerAddress: "Karachi" };
const employee = { _id: userId, role: "Employee", isActive: true, sellerId: { _id: sellerId, isActive: true }, canManagePetroleumInvoices: true };
const sample = () => ({
  invoiceType: "Sale Invoice", invoiceDate: "2026-05-15", sellerNTNCNIC: "7654321", sellerBusinessName: "Logic Layer Pvt Ltd",
  sellerProvince: "Sindh", sellerAddress: "Karachi", buyerNTNCNIC: "1000000000000", buyerBusinessName: "Fuel Station",
  buyerProvince: "Sindh", buyerAddress: "Karachi", invoiceRefNo: "SI-20260515-001", scenarioId: "SN012", buyerRegistrationType: "Unregistered",
  items: [{ hsCode: "0101.2100", productDescription: "Petroleum Product", rate: "1.43%", uoM: "Numbers, pieces, units", quantity: 123,
    totalValues: 132, valueSalesExcludingST: 100, fixedNotifiedValueOrRetailPrice: 0, salesTaxApplicable: 1.43, salesTaxWithheldAtSource: 2,
    extraTax: 0, furtherTax: 0, sroScheduleNo: "1450(I)/2021", fedPayable: 0, discount: 0, saleType: "Petroleum Products", sroItemSerialNo: "4" }],
});
const validBody = (published = false) => ({ ...(published ? { invoiceNumber: "7654321DI1234567890123" } : {}),
  validationResponse: { statusCode: "00", status: "Valid", error: "", invoiceStatuses: [{ statusCode: "00", status: "Valid", error: "", errorCode: "" }] },
});
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const req = (body = {}) => ({ user: employee, params: { id }, body, query: {} });

function harness(requestFbr) {
  const state = { _id: id, sellerId, createdBy: userId, status: "draft", payload: normalizePetroleumPayload(sample(), seller), updatedAt: new Date(1000) };
  state.payload.items[0].petroleumLevyOn = "No Levy";
  let clock = 1000;
  const matches = (filter) => Object.entries(filter).every(([key, value]) => key === "updatedAt" ? new Date(state[key]).getTime() === new Date(value).getTime() : String(state[key]) === String(value));
  const Model = {
    async findOne(filter) { return matches(filter) ? structuredClone(state) : null; },
    async findOneAndUpdate(filter, update) {
      if (!matches(filter)) return null;
      Object.assign(state, update.$set, { updatedAt: new Date(++clock) });
      return structuredClone(state);
    },
    async updateOne(filter, update) { const result = await this.findOneAndUpdate(filter, update); return { matchedCount: result ? 1 : 0 }; },
    async findOneAndDelete(filter) { return matches(filter) ? structuredClone(state) : null; },
    async create(data) { Object.assign(state, data); return structuredClone(state); },
  };
  const secret = "test-petroleum-token-never-expose";
  const SellerModel = { findById() { return { select: async () => ({ ...seller, fbrToken: encryptToken(secret, tokenContext("Seller", sellerId, "fbrToken")) }) }; } };
  const events = [];
  const handlers = createPetroleumHandlers({ Model, SellerModel, requestFbr: requestFbr || (async (operation, token, payload) => {
    assert.equal(token, secret); assert.equal(payload.scenarioId, undefined);
    return { valid: true, invoiceNumber: operation === "publish" ? "7654321DI1234567890123" : "", body: validBody(operation === "publish") };
  }), auditEvent: async (_req, action) => events.push(action) });
  return { state, Model, handlers, events };
}

test("petroleum access defaults off and petroleum storage is separate from ordinary invoices", () => {
  assert.equal(new User({}).canManagePetroleumInvoices, false);
  assert.notEqual(PetroleumInvoice.collection.name, Invoice.collection.name);
  const result = response(); verify({ user: employee }, result);
  assert.equal(result.body.user.canManagePetroleumInvoices, true);
  verify({ user: { ...employee, canManagePetroleumInvoices: undefined } }, result);
  assert.equal(result.body.user.canManagePetroleumInvoices, false);
});

test("the supplied petroleum JSON preserves its amounts, optional fields and reference; production excludes scenarioId", () => {
  const source = sample();
  const payload = normalizePetroleumPayload(source, seller);
  assert.deepEqual(payload.items, source.items);
  assert.equal(payload.invoiceRefNo, source.invoiceRefNo);
  assert.equal(payload.scenarioId, undefined);
  assert.equal(payload.items[0].petroleumLevyOn, undefined);
  assert.equal(source.scenarioId, "SN012");
});

test("petroleum payload rejects wrong sellers, non-petroleum items, bad dates and invalid numeric values", () => {
  for (const mutate of [
    (p) => { p.sellerNTNCNIC = "1111111"; }, (p) => { p.items[0].saleType = "Other"; },
    (p) => { p.invoiceDate = "2026-02-30"; }, (p) => { p.items[0].quantity = 0; },
    (p) => { p.items[0].salesTaxApplicable = -1; }, (p) => { p.items[0].totalValues = "132"; },
    (p) => { p.items = []; }, (p) => { p.scenarioId = "SN001"; }, (p) => { p.items[0].petroleumLevyOn = "unknown basis"; },
  ]) { const p = sample(); mutate(p); assert.throws(() => normalizePetroleumPayload(p, seller)); }
  const p = sample(); p.invoiceType = "Debit Note"; p.invoiceRefNo = "";
  assert.throws(() => normalizePetroleumPayload(p, seller), /reference/);
});

test("registered buyers require NTN; unregistered NTN is optional", () => {
  const p = sample(); p.buyerNTNCNIC = ""; p.items[0].extraTax = "";
  assert.equal(normalizePetroleumPayload(p, seller).buyerNTNCNIC, "");
  assert.equal(normalizePetroleumPayload(p, seller).items[0].extraTax, "");
  p.buyerRegistrationType = "Registered";
  assert.throws(() => normalizePetroleumPayload(p, seller), /NTN/);
});

test("petroleum drafts require the IRIS levy category and an explicit notified value for every line before calling FBR", async () => {
  const input = sample();
  input.items = [" no levy ", "direct sale", "RETAIL SALE", "Differential"].map((petroleumLevyOn, index) => ({
    ...input.items[0], petroleumLevyOn, fixedNotifiedValueOrRetailPrice: index === 2 ? 125.75 : 0,
  }));
  const { state, handlers } = harness(async (operation, _token, payload) => {
    assert.deepEqual(payload.items.map((item) => item.petroleumLevyOn), ["No Levy", "Direct Sale", "Retail Sale", "Differential"]);
    assert.deepEqual(payload.items.map((item) => item.fixedNotifiedValueOrRetailPrice), [0, 0, 125.75, 0]);
    const body = validBody(operation === "publish");
    return { valid: true, body, invoiceNumber: body.invoiceNumber };
  });
  const draft = normalizePetroleumPayload(input, seller);
  for (const [change, expected] of [
    ...[undefined, 0, 123, "Quantity", "Value"].map((petroleumLevyOn) => [{ petroleumLevyOn }, /Item 2.*Petroleum Levy Rate/]),
    [{ fixedNotifiedValueOrRetailPrice: undefined }, /Item 2.*Fixed \/ Notified Value/],
    [{ fixedNotifiedValueOrRetailPrice: "" }, /Item 2.*Fixed \/ Notified Value/],
  ]) {
    state.payload = normalizePetroleumPayload({
      ...draft, items: draft.items.map((item, index) => index === 1 ? { ...item, ...change } : item),
    }, seller);
    for (const operation of ["validate", "publish"]) {
      const res = response();
      await handlers[operation](req(), res);
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, expected);
      assert.equal(state.status, "draft");
    }
  }
  state.payload = draft;
  const res = response();
  await handlers.validate(req(), res);
  assert.equal(res.statusCode, 200);
  const publish = response();
  await handlers.publish(req(), publish);
  assert.equal(publish.statusCode, 200);
});

test("FBR success requires explicit valid status, valid item statuses and a receipt for publication", () => {
  for (const body of [null, {}, { raw: "html" }, { validationResponse: { statusCode: "01" } },
    { ...validBody(), statusCode: "01" }, { validationResponse: { statusCode: "00", invoiceStatuses: [{ statusCode: "01", error: "bad rate" }] } },
    { ...validBody(), success: false }, { ...validBody(), error: "rejected" }]) {
    assert.equal(inspectPetroleumResponse(true, body).valid, false);
  }
  assert.equal(inspectPetroleumResponse(false, validBody()).valid, false);
  assert.equal(inspectPetroleumResponse(true, validBody()).valid, true);
  assert.equal(inspectPetroleumResponse(true, validBody(), true).valid, false);
  assert.equal(inspectPetroleumResponse(true, validBody(true), true).valid, true);
  const rejection = inspectPetroleumResponse(true, {
    validationResponse: { statusCode: "01", invoiceStatuses: [{ statusCode: "01", itemSNo: "2", errorCode: "0090" }] },
  });
  assert.equal(rejection.valid, false);
  assert.match(rejection.error, /Item 2:.*Fixed \/ Notified Value or Retail Price \(0090\)/);
});

test("the FBR client uses production endpoints, exact payloads and server credentials without retries", async () => {
  const payload = normalizePetroleumPayload(sample(), seller);
  payload.items[0].petroleumLevyOn = "No Levy";
  for (const operation of ["validate", "publish"]) {
    let calls = 0;
    const result = await requestPetroleumFbr(operation, "test-secret", payload, async (url, options) => {
      calls++; assert.ok(url.endsWith(operation === "publish" ? "/postinvoicedata" : "/validateinvoicedata"));
      assert.equal(options.headers.Authorization, "Bearer test-secret"); assert.equal(options.redirect, "error");
      assert.deepEqual(JSON.parse(options.body), payload);
      return { ok: true, status: 200, json: async () => validBody(operation === "publish") };
    });
    assert.equal(calls, 1); assert.equal(result.valid, true);
  }
});

test("existing petroleum drafts send FBR-compatible JSON in validation and publication", async () => {
  const sent = [];
  const { handlers, state } = harness((operation, token, payload) =>
    requestPetroleumFbr(operation, token, payload, async (url, options) => {
      const body = JSON.parse(options.body);
      sent.push(body);
      const incompatible = body.items.some((item) => typeof item.extraTax !== "number" || item.productDescription.includes('"')) ||
        body.buyerAddress.includes("\n") || (body.invoiceType === "Sale Invoice" && body.invoiceRefNo !== "");
      return incompatible
        ? { ok: false, status: 400, json: async () => ({ Code: "03", error: "Requested JSON in Malformed" }) }
        : { ok: true, status: 200, json: async () => validBody(url.endsWith("/postinvoicedata")) };
    }));
  Object.assign(state.payload, {
    sellerBusinessName: "Saved Seller", buyerAddress: 'Fuel Station\n"Main Road"', scenarioId: "SN012",
  });
  Object.assign(state.payload.items[0], { extraTax: "", productDescription: 'Fuel\t3" line' });
  state.payload.items.push({ ...state.payload.items[0], extraTax: 1.75 });
  const saved = structuredClone(state.payload);

  const validation = response();
  await handlers.validate(req(), validation);
  assert.equal(validation.statusCode, 200);
  state.payload.invoiceType = "Debit Note";
  state.payload.invoiceRefNo = "7654321DI1234567890123";
  const publication = response();
  await handlers.publish(req(), publication);
  assert.equal(publication.statusCode, 200);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].invoiceRefNo, "");
  assert.equal(sent[1].invoiceRefNo, state.payload.invoiceRefNo);
  assert.deepEqual(sent[1], sent[2]);
  for (const body of sent) {
    assert.equal(body.scenarioId, undefined);
    assert.equal(body.sellerBusinessName, "Saved Seller");
    assert.equal(body.buyerAddress, "Fuel Station 'Main Road'");
    assert.equal(body.items[0].productDescription, "Fuel 3 inch line");
    assert.equal(body.items[0].petroleumLevyOn, "No Levy");
    assert.deepEqual(body.items.map((item) => item.extraTax), [0, 1.75]);
  }
  assert.deepEqual(state.payload, { ...saved, invoiceType: "Debit Note", invoiceRefNo: state.payload.invoiceRefNo });
});

test("anonymous/disabled users cannot use any petroleum route; an existing token follows permission changes", async (t) => {
  let current = { ...employee, canManagePetroleumInvoices: false };
  t.mock.method(User, "findById", () => ({ select() { return this; }, populate: async () => current }));
  t.mock.method(PetroleumInvoice, "find", () => ({ select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] }));
  t.mock.method(PetroleumInvoice, "countDocuments", async () => 0);
  const app = express(); app.use(express.json()); app.use("/petroleum", petroleumRouter);
  const server = await new Promise((resolve) => { const running = app.listen(0, "127.0.0.1", () => resolve(running)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/petroleum`;
  const token = jwt.sign({ _id: userId }, process.env.JWT_KEY);
  assert.equal((await fetch(base)).status, 401);
  for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", `/${id}`], ["PUT", `/${id}`], ["DELETE", `/${id}`], ["POST", `/${id}/validate`], ["POST", `/${id}/publish`]]) {
    const result = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}` } });
    assert.equal(result.status, 403);
  }
  current = { ...current, canManagePetroleumInvoices: true };
  assert.equal((await fetch(base, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  current = { ...current, canManagePetroleumInvoices: false };
  assert.equal((await fetch(base, { headers: { Authorization: `Bearer ${token}` } })).status, 403);
  current = { ...current, role: "admin", sellerId: null };
  assert.equal((await fetch(base, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
});

test("petroleum status and seller filters apply before pagination and keep seller access scoped", async () => {
  const calls = [];
  const Model = {
    find(filter) {
      calls.push(["find", filter]);
      return { select() { return this; }, sort() { return this; }, skip(offset) { calls.push(["offset", offset]); return this; },
        limit() { return this; }, lean: async () => [] };
    },
    async countDocuments(filter) { calls.push(["count", filter]); return 21; },
  };
  const { list } = createPetroleumHandlers({ Model });
  const admin = { _id: userId, role: "admin" };
  const result = response();
  await list({ user: admin, query: { sellerId: otherSellerId, status: "published", page: "2" } }, result);
  const published = { sellerId: otherSellerId, status: "published" };
  assert.deepEqual(calls, [["find", published], ["offset", 20], ["count", published]]);
  assert.deepEqual(result.body.pagination, { page: 2, limit: 20, total: 21, pages: 2 });

  calls.length = 0;
  await list({ user: employee, query: { status: "unpublished" } }, response());
  const unpublished = { sellerId, status: { $ne: "published" } };
  assert.deepEqual(calls, [["find", unpublished], ["offset", 0], ["count", unpublished]]);

  calls.length = 0;
  const denied = response();
  await list({ user: employee, query: { sellerId: otherSellerId, status: "published" } }, denied);
  assert.equal(denied.statusCode, 403);
  const invalid = response();
  await list({ user: admin, query: { status: ["published"] } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.equal(calls.length, 0);
});

test("only admins can grant access, and profile updates cannot grant it", async (t) => {
  const doc = { ...employee, sellerId, canManagePetroleumInvoices: false, async save() {}, toObject() { return { canManagePetroleumInvoices: this.canManagePetroleumInvoices }; } };
  t.mock.method(User, "findById", async () => doc);
  const denied = response(); await updateUser(req({ canManagePetroleumInvoices: true }), denied);
  assert.equal(denied.statusCode, 403);
  const profile = response(); await updateProfile(req({ canManagePetroleumInvoices: true }), profile);
  assert.equal(doc.canManagePetroleumInvoices, false);
  const allowed = response(); await updateUser({ ...req({ canManagePetroleumInvoices: true }), user: { _id: userId, role: "admin" } }, allowed);
  assert.equal(allowed.statusCode, 200); assert.equal(doc.canManagePetroleumInvoices, true);
  const invalid = response(); await updateUser({ ...req({ canManagePetroleumInvoices: "false" }), user: { role: "admin" } }, invalid);
  assert.equal(invalid.statusCode, 400);
  const invalidCreate = response(); await createUser({ ...req({ canManagePetroleumInvoices: "true" }), user: { role: "admin" } }, invalidCreate);
  assert.equal(invalidCreate.statusCode, 400);
});

test("petroleum lookup and mutations cannot reach another seller's invoice", async () => {
  for (const operation of ["get", "update", "validate", "publish", "remove"]) {
    const { state, handlers } = harness(); state.sellerId = otherSellerId;
    const res = response(); await handlers[operation](req({ payload: sample() }), res);
    assert.ok([404, 409].includes(res.statusCode), `${operation}: ${res.statusCode}`);
  }
});

test("creating a petroleum draft binds its seller and ignores forged publication metadata", async () => {
  const { state, handlers } = harness();
  const res = response(); await handlers.create(req({ payload: { ...sample(), status: "published", invoiceNumber: "fake" }, status: "published", invoiceNumber: "fake" }), res);
  assert.equal(res.statusCode, 201); assert.equal(state.status, "draft"); assert.equal(state.sellerId, sellerId);
  assert.equal(state.invoiceNumber, undefined); assert.equal(state.payload.invoiceNumber, undefined);
  const wrongSeller = response(); await handlers.create(req({ sellerId: otherSellerId, payload: sample() }), wrongSeller);
  assert.equal(wrongSeller.statusCode, 403);
});

test("standalone validation does not publish and edits invalidate prior validation", async () => {
  const { handlers, state } = harness(); const res = response();
  await handlers.validate(req(), res); assert.equal(res.statusCode, 200); assert.equal(state.status, "draft"); assert.ok(state.lastValidatedAt);
  await handlers.update(req({ payload: sample(), updatedAt: state.updatedAt }), response());
  assert.equal(state.lastValidatedAt, null); assert.equal(state.validationResponse, null);
});

test("publication revalidates, stores the receipt and permits only one concurrent POST", async () => {
  let posts = 0, validations = 0;
  const { handlers, state, events } = harness(async (operation) => {
    if (operation === "publish") posts++; else validations++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { valid: true, invoiceNumber: "7654321DI1234567890123", body: validBody(operation === "publish") };
  });
  const a = response(), b = response(); await Promise.all([handlers.publish(req(), a), handlers.publish(req(), b)]);
  assert.equal(posts, 1); assert.equal(validations, 1); assert.equal(state.status, "published");
  assert.equal(state.invoiceNumber, "7654321DI1234567890123"); assert.deepEqual(events, ["petroleum.fbr.accepted"]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  for (const operation of ["publish", "update", "remove"]) { const res = response(); await handlers[operation](req({ payload: sample() }), res); assert.equal(res.statusCode, 409); }
});

test("validation failures never POST and leave the draft editable", async () => {
  const operations = [];
  const { handlers, state } = harness(async (operation) => { operations.push(operation); return { valid: false, error: "Invalid rate", body: { validationResponse: { statusCode: "01", error: "Invalid rate" } } }; });
  const res = response(); await handlers.publish(req(), res);
  assert.equal(res.statusCode, 422); assert.deepEqual(operations, ["validate"]); assert.equal(state.status, "draft");
});

test("a validation network failure is safe to retry; a publish timeout blocks further submission", async () => {
  for (const failurePhase of ["validate", "publish"]) {
    const { handlers, state } = harness(async (operation) => {
      if (operation === failurePhase) throw new Error("network failure");
      return { valid: true, body: validBody() };
    });
    const res = response(); await handlers.publish(req(), res);
    assert.equal(res.statusCode, 502); assert.equal(state.status, failurePhase === "publish" ? "uncertain" : "draft");
    if (failurePhase === "publish") { const retry = response(); await handlers.publish(req(), retry); assert.equal(retry.statusCode, 409); }
  }
});

test("only an explicit FBR rejection without a receipt releases publication for retry", async () => {
  const malformed = { Code: "03", error: "Requested JSON in Malformed" };
  for (const [body, rejected] of [
    [{ validationResponse: { statusCode: "01", error: "Rejected" } }, true],
    [malformed, true],
    [{ ...malformed, invoiceStatuses: [{ invoiceNo: "accepted-item-1" }] }, false],
    [{}, false],
  ]) {
    const { handlers, state } = harness(async (operation) => {
      if (operation === "validate") return { valid: true, body: validBody() };
      return { ...inspectPetroleumResponse(body.Code !== "03", body, true), body };
    });
    const res = response(); await handlers.publish(req(), res);
    assert.equal(res.statusCode, rejected ? 422 : 502); assert.equal(state.status, rejected ? "draft" : "uncertain");
    if (body === malformed) assert.match(res.body.error, /^FBR 03/);
  }
});

test("a database failure after FBR acceptance retains a blocked reconciliation state", async () => {
  const { handlers, Model, state } = harness();
  const original = Model.findOneAndUpdate;
  Model.findOneAndUpdate = async function (filter, update, ...rest) {
    if (update.$set.status === "published") throw new Error("Database unavailable");
    return original.call(this, filter, update, ...rest);
  };
  const res = response(); await handlers.publish(req(), res);
  assert.equal(res.statusCode, 502); assert.equal(state.status, "uncertain");
});

test("stale browser versions cannot validate or publish a newer invoice", async () => {
  let calls = 0;
  const { handlers, state } = harness(async () => { calls++; return { valid: true, body: validBody() }; });
  for (const operation of ["validate", "publish", "update"]) {
    const res = response();
    await handlers[operation](req({ updatedAt: new Date(0).toISOString(), payload: sample() }), res);
    assert.equal(res.statusCode, 409);
  }
  assert.equal(calls, 0); assert.equal(state.status, "draft");
});

test("an item receipt in an otherwise rejected response blocks automatic resubmission", async () => {
  const { handlers, state } = harness(async (operation) => operation === "validate" ? { valid: true, body: validBody() } : {
    valid: false, body: { validationResponse: { statusCode: "01", invoiceStatuses: [{ invoiceNo: "accepted-item-1", statusCode: "00" }, { statusCode: "01", error: "bad item" }] } },
  });
  const res = response(); await handlers.publish(req(), res);
  assert.equal(res.statusCode, 502); assert.equal(state.status, "uncertain");
});

const buyerId = new mongoose.Types.ObjectId().toString();
const productId = new mongoose.Types.ObjectId().toString();
const catalogueBuyer = { _id: buyerId, sellerId, ntnNumber: "1234567", buyerBusinessName: "Saved Fuel Buyer", province: "Punjab", address: "Lahore", registrationType: "Registered" };
const catalogueProduct = { _id: productId, sellerId, itemName: "Motor Spirit", itemSaleType: "Petroleum Products", hsCode: "2710.1210", unitOfMeasurement: "Liter", sellingPrice: 100, taxRate: "1.43", sroSchedule: "Saved SRO", sroItem: "4" };
const selectionModels = () => ({
  BuyerModel: { async findOne(filter) { assert.equal(String(filter.sellerId), sellerId); return filter._id === buyerId ? catalogueBuyer : null; } },
  ItemModel: { async findOne(filter) { assert.equal(String(filter.sellerId), sellerId); return filter._id === productId ? catalogueProduct : null; } },
});

test("buyer and item selections use seller-owned records, override forged details and calculate saved amounts", async () => {
  const input = sample();
  Object.assign(input.items[0], { quantity: 2, discount: 10, totalValues: 999, salesTaxApplicable: 999, hsCode: "0000.0000", rate: "99%", extraTax: 2, furtherTax: 3 });
  const result = await resolvePetroleumSelection({ input, seller, buyerId, itemLinks: [{ itemId: productId, unitPrice: 100 }], ...selectionModels() });
  assert.equal(String(result.buyerId), buyerId);
  assert.deepEqual(result.itemLinks, [{ itemId: productId, unitPrice: 100 }]);
  assert.equal(result.payload.buyerBusinessName, "Saved Fuel Buyer"); assert.equal(result.payload.buyerNTNCNIC, "1234567");
  assert.equal(result.payload.buyerProvince, "Punjab"); assert.equal(result.payload.buyerAddress, "Lahore");
  const line = result.payload.items[0];
  assert.equal(line.hsCode, "2710.1210"); assert.equal(line.uoM, "Liter"); assert.equal(line.rate, "1.43%");
  assert.equal(line.sroScheduleNo, "Saved SRO"); assert.equal(line.valueSalesExcludingST, 190);
  assert.equal(line.salesTaxApplicable, 2.72); assert.equal(line.totalValues, 197.72);
  assert.equal(result.payload.buyerId, undefined); assert.equal(line.itemId, undefined); assert.equal(line.unitPrice, undefined);
});

test("foreign/deleted buyers and items, non-petroleum products and excessive discounts are rejected", async () => {
  const options = { input: sample(), seller, buyerId, itemLinks: [{ itemId: productId, unitPrice: 100 }], ...selectionModels() };
  await assert.rejects(resolvePetroleumSelection({ ...options, buyerId: otherSellerId }), /buyer/);
  await assert.rejects(resolvePetroleumSelection({ ...options, itemLinks: [{ itemId: otherSellerId, unitPrice: 100 }] }), /does not belong/);
  await assert.rejects(resolvePetroleumSelection({ ...options, itemLinks: [{ itemId: "invalid", unitPrice: 100 }] }), /Invalid item/);
  await assert.rejects(resolvePetroleumSelection({ ...options, ItemModel: { findOne: async () => ({ ...catalogueProduct, itemSaleType: "Goods at standard rate (default)" }) } }), /not a petroleum/);
  const input = sample(); input.items[0].discount = 1000; input.items[0].quantity = 1;
  await assert.rejects(resolvePetroleumSelection({ ...options, input }), /discount exceeds/);
  await assert.rejects(resolvePetroleumSelection({ ...options, itemLinks: [{ itemId: productId, unitPrice: -1 }] }), /Unit price/);
  await assert.rejects(resolvePetroleumSelection({ ...options, itemLinks: [{}, {}] }), /match the invoice rows/);
});

test("catalogue selections are persisted with the creator and saving never calls FBR", async () => {
  let saved;
  const handlers = createPetroleumHandlers({
    Model: { create: async (data) => { saved = data; return data; } },
    SellerModel: { findById: () => ({ select: async () => seller }) }, ...selectionModels(),
    requestFbr: async () => { throw new Error("Saving must not call FBR"); },
  });
  const result = response();
  await handlers.create(req({ buyerId, itemLinks: [{ itemId: productId, unitPrice: 100 }], payload: sample(), createdBy: otherSellerId }), result);
  assert.equal(result.statusCode, 201); assert.equal(saved.createdBy, userId); assert.equal(saved.sellerId, sellerId);
  assert.equal(String(saved.buyerId), buyerId); assert.equal(String(saved.itemLinks[0].itemId), productId);
  assert.equal(saved.payload.items[0].hsCode, catalogueProduct.hsCode);
});

test("imported invoice amounts stay intact without catalogue selections; non-percentage rates use explicit tax amounts", async () => {
  const imported = await resolvePetroleumSelection({ input: sample(), seller, ...selectionModels() });
  assert.deepEqual(imported.payload.items, sample().items);
  const result = await resolvePetroleumSelection({ input: sample(), seller, itemLinks: [{ itemId: productId, unitPrice: 100 }], ...selectionModels(),
    ItemModel: { findOne: async () => ({ ...catalogueProduct, taxRate: "Rs. 5 per liter" }) } });
  assert.equal(result.payload.items[0].rate, "Rs. 5 per liter"); assert.equal(result.payload.items[0].salesTaxApplicable, 1.43);
});

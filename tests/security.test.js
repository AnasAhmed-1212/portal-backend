import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import Seller from "../models/seller.js";
import SandboxSeller from "../models/sandboxSeller.js";
import Buyer from "../models/buyer.js";
import Item from "../models/item.js";
import User from "../models/user.js";
import Invoice from "../models/invoice1.js";
import { encryptToken, decryptToken, tokenContext, getTokenKey } from "../security/tokenVault.js";
import { createReferenceRouter } from "../routes/fbrReference.js";
import { migrateCollection } from "../scripts/migrateTokens.js";
import { login, verify } from "../controller/authControl.js";
import { updateBuyer, getAllBuyers } from "../controller/buyerController.js";
import { updateItem, getItems } from "../controller/itemController.js";
import { updateProfile } from "../controller/userController.js";
import { createInvoice, getAllInvoices, getDashboardStats, publishInvoice } from "../controller/invoice1Controller.js";
import { updateSeller } from "../controller/sellerController.js";
import invoiceRouter from "../routes/invoice1.js";

process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.JWT_KEY = randomBytes(32).toString("hex");
const sellerId = new mongoose.Types.ObjectId();
const otherId = new mongoose.Types.ObjectId();
const userId = new mongoose.Types.ObjectId();
const employee = { _id: userId, role: "Employee", isActive: true, sellerId: { _id: sellerId, isActive: true } };
const context = tokenContext("Seller", sellerId, "fbrToken");
const secret = "test-fbr-secret-never-return";
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const originals = [];
const stub = (object, key, value) => { originals.push([object, key, object[key]]); object[key] = value; };
beforeEach(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });
after(() => { while (originals.length) { const [o, k, v] = originals.pop(); o[k] = v; } });

test("token encryption is randomized, authenticated, seller-bound and rejects plaintext", () => {
  const a = encryptToken(secret, context), b = encryptToken(secret, context);
  assert.notEqual(a, b);
  assert.equal(a.includes(secret), false);
  assert.equal(decryptToken(a, context), secret);
  assert.throws(() => decryptToken(a, tokenContext("Seller", otherId, "fbrToken")));
  assert.throws(() => decryptToken(a, tokenContext("SandboxSeller", sellerId, "sandboxToken")));
  const parts = a.split(":");
  const bytes = Buffer.from(parts[4], "base64"); bytes[0] ^= 1; parts[4] = bytes.toString("base64");
  assert.throws(() => decryptToken(parts.join(":"), context));
  assert.throws(() => decryptToken(secret, context), /migration/);
});

test("missing/wrong encryption keys fail closed", () => {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  const encrypted = encryptToken(secret, context);
  try {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    assert.throws(getTokenKey);
    process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    assert.throws(() => decryptToken(encrypted, context));
  } finally { process.env.TOKEN_ENCRYPTION_KEY = key; }
});

test("production and sandbox model saves encrypt storage and redact all serialization", async () => {
  for (const [model, field] of [[Seller, "fbrToken"], [SandboxSeller, "sandboxToken"]]) {
    let stored;
    stub(model.collection, "insertOne", async (doc) => { stored = doc; return { acknowledged: true, insertedId: doc._id }; });
    const doc = new model({ sellerNTNCNIC: "1234567", sellerBusinessName: "Test", sellerProvince: "Sindh", sellerAddress: "Test", createdBy: userId, [field]: secret });
    await doc.save();
    assert.equal(decryptToken(stored[field], tokenContext(model.modelName, doc._id, field)), secret);
    assert.equal(doc.toJSON()[field], undefined);
    assert.equal(doc.toObject()[field], undefined);
    assert.equal(JSON.stringify({ sellerId: doc }).includes(secret), false);
    assert.equal(model.schema.path(field).options.select, false);
    if (model === Seller) assert.equal(doc.hasFbrToken, true);
  }
});

test("migration encrypts legacy values, verifies encrypted values, and uses compare-and-set", async () => {
  const rows = [{ _id: sellerId, fbrToken: secret }];
  const fake = { modelName: "Seller", collection: {
    find: () => (async function* () { yield* rows; })(),
    async updateOne(filter, update) {
      assert.equal(filter.fbrToken, rows[0].fbrToken);
      Object.assign(rows[0], update.$set);
      return { matchedCount: 1 };
    },
  } };
  assert.deepEqual(await migrateCollection(fake, "fbrToken", "hasFbrToken"), { migrated: 1, verified: 0 });
  assert.equal(rows[0].hasFbrToken, true);
  assert.equal(decryptToken(rows[0].fbrToken, context), secret);
  assert.deepEqual(await migrateCollection(fake, "fbrToken", "hasFbrToken"), { migrated: 0, verified: 1 });
});

test("auth responses contain configuration status but no FBR credential", async () => {
  const user = { ...employee, name: "Test", email: "test@example.invalid", password: await bcrypt.hash("test-password", 4), sellerId: new Seller({ _id: sellerId, fbrToken: secret, hasFbrToken: true, isActive: true }) };
  stub(User, "findOne", () => ({ populate: async () => user }));
  stub(Seller, "findById", async () => user.sellerId);
  const res = response();
  await login({ body: { email: user.email, password: "test-password" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.user.sellerId.hasFbrToken, true);
  assert.equal(JSON.stringify(res.body).includes(secret), false);
  verify({ user }, res);
  assert.equal(JSON.stringify(res.body).includes(secret), false);
});

test("unassigned/deleted seller employees are rejected at login and buyer/item list handlers", async () => {
  stub(User, "findOne", () => ({ populate: async () => ({ ...employee, sellerId: null }) }));
  stub(Seller, "findById", async () => null);
  const res = response();
  await login({ body: { email: "test", password: "test" } }, res);
  assert.equal(res.statusCode, 403);
  for (const handler of [getAllBuyers, getItems]) {
    const result = response();
    await handler({ user: { ...employee, sellerId: null } }, result);
    assert.equal(result.statusCode, 403);
  }
});

test("employee updates ignore seller reassignment and MongoDB update operators", async () => {
  let saved;
  stub(Buyer, "findById", async () => ({ sellerId, set(data) { saved = data; }, async save() { return saved; } }));
  const req = { user: employee, params: { id: otherId.toString() }, body: { buyerName: "Changed", sellerId: otherId, $set: { sellerId: otherId } } };
  await updateBuyer(req, response());
  assert.deepEqual(saved, { buyerName: "Changed" });
  stub(Item, "findById", async () => ({ sellerId }));
  stub(Item, "findByIdAndUpdate", async (_id, data) => { saved = data; return data; });
  await updateItem({ ...req, body: { itemName: "Changed", sellerId: otherId, $unset: { sellerId: "" } } }, response());
  assert.deepEqual(saved, { itemName: "Changed" });
});

test("other-seller records reject employee edits", async () => {
  for (const [model, handler] of [[Buyer, updateBuyer], [Item, updateItem]]) {
    stub(model, "findById", async () => ({ sellerId: otherId }));
    const res = response();
    await handler({ user: employee, params: { id: otherId.toString() }, body: {} }, res);
    assert.equal(res.statusCode, 403);
  }
});

test("profile password changes are hashed and remain usable for login", async () => {
  const user = { password: "old", async save() {}, toObject() { return { password: this.password }; } };
  stub(User, "findById", async () => user);
  const res = response();
  await updateProfile({ user: employee, body: { password: "replacement-password" } }, res);
  assert.equal(res.statusCode, 200);
  assert.notEqual(user.password, "replacement-password");
  assert.equal(await bcrypt.compare("replacement-password", user.password), true);
  assert.equal(res.body.user.password, undefined);
});

test("blank seller token preserves credential; replacement saves encrypted and never returns it", async () => {
  const encrypted = encryptToken(secret, context);
  const seller = Seller.hydrate({ _id: sellerId, sellerNTNCNIC: "1234567", sellerBusinessName: "Test", sellerProvince: "Sindh", sellerAddress: "Test", fbrToken: encrypted, hasFbrToken: true });
  stub(Seller, "findById", async () => seller);
  stub(Seller.collection, "updateOne", async () => ({ matchedCount: 1 }));
  stub(mongoose.model("AuditEvent"), "create", async () => ({}));
  const res = response();
  await updateSeller({ user: { ...employee, role: "admin" }, params: { id: sellerId }, body: { fbrToken: "" } }, res);
  assert.equal(seller.fbrToken, encrypted);
  await updateSeller({ user: { ...employee, role: "admin" }, params: { id: sellerId }, body: { fbrToken: "replacement-secret" } }, res);
  assert.equal(decryptToken(seller.fbrToken, context), "replacement-secret");
  assert.equal(JSON.stringify(res.body).includes("replacement-secret"), false);
});

test("invoice creation cannot forge publication status or upstream receipts", async () => {
  let data;
  stub(Invoice.prototype, "save", async function () { data = this.toObject(); return this; });
  const res = response();
  await createInvoice({ user: employee, body: { isPublished: true, fbrPostPending: true, fbrResponse: { fake: true }, publishedAt: new Date(), invoiceNumber: "fake", items: [] } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(data.isPublished, false);
  assert.equal(data.fbrPostPending, false);
  assert.equal(data.fbrResponse, null);
  assert.equal(data.invoiceNumber, undefined);
  assert.equal(invoiceRouter.stack.some((layer) => layer.route?.path?.includes("mark-published")), false);
});

test("invoice lists respect seller access and dashboard publication counts require a receipt", async () => {
  const records = [
    { sellerId: String(sellerId), isPublished: true, invoiceNumber: "test-receipt" },
    { sellerId: String(otherId), isPublished: true, fbrResponse: { invoiceNumber: "legacy-receipt" } },
    { sellerId: String(otherId), isPublished: true },
    { sellerId: String(otherId), isPublished: false, fbrPostPending: true },
  ];
  stub(Invoice, "find", (filter) => {
    const matching = records.filter((record) => !filter.sellerId || record.sellerId === filter.sellerId);
    return { sort: async () => matching, select: async () => matching };
  });
  const admin = { _id: userId, role: "admin" };
  const adminList = response();
  await getAllInvoices({ user: admin }, adminList);
  assert.equal(adminList.body.data.length, 4);
  const employeeList = response();
  await getAllInvoices({ user: employee }, employeeList);
  assert.deepEqual(employeeList.body.data, [records[0]]);
  const stats = response();
  await getDashboardStats({ user: admin }, stats);
  assert.equal(stats.body.data.publishedInvoices, 2);
  assert.equal(stats.body.data.unpublishedInvoices, 2);
});

test("publish decrypts server credential and preserves Exempt and optional unregistered NTN", async () => {
  const id = new mongoose.Types.ObjectId();
  const invoice = new Invoice({ _id: id, sellerId, invoiceType: "Sale Invoice", invoiceDate: "2026-10-31", sellerNTNCNIC: "1234567", sellerBusinessName: "Test", sellerProvince: "Sindh", sellerAddress: "Test", buyerNTNCNIC: "", buyerRegistrationType: "Unregistered", buyerBusinessName: "Buyer", buyerProvince: "Sindh", buyerAddress: "Test", items: [{ hsCode: "0102.2930", productDescription: "Test", rate: "Exempt", uoM: "Units", quantity: 1, totalValues: 10, valueSalesExcludingST: 10, salesTaxApplicable: 0, saleType: "Exempt goods" }] });
  await invoice.validate();
  stub(Invoice, "findById", async () => invoice);
  stub(Invoice, "updateOne", async (_filter, update) => {
    Object.assign(invoice, update.$set);
    return { matchedCount: 1 };
  });
  stub(Invoice, "findOneAndUpdate", async (_filter, update) => Object.assign(invoice, update.$set));
  stub(Seller, "findById", () => ({ select: async () => ({ _id: sellerId, isActive: true, fbrToken: encryptToken(secret, context) }) }));
  stub(mongoose.model("AuditEvent"), "create", async () => ({}));
  let calls = 0;
  stub(globalThis, "fetch", async (_url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, `Bearer ${secret}`);
    const payload = JSON.parse(options.body);
    assert.equal(payload.items[0].rate, "Exempt");
    assert.equal(payload.buyerNTNCNIC, "");
    return { ok: true, status: 200, text: async () => JSON.stringify({ invoiceNumber: "test-receipt", validationResponse: { statusCode: "00", status: "Valid", invoiceStatuses: [{ statusCode: "00", status: "Valid" }] } }) };
  });
  const res = response();
  await publishInvoice({ user: employee, params: { id: id.toString() } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(calls, 2);
  assert.equal(invoice.isPublished, true);
  invoice.buyerRegistrationType = "Registered";
  await assert.rejects(invoice.validate(), /NTN\/CNIC/);
});

test("ordinary invoices stop on tax mismatches, Code 03 and invalid line status", async () => {
  const invoice = mockOrdinaryInvoice();
  const sent = [];
  let body;
  let upstreamStatus = 200;
  stub(globalThis, "fetch", async (url, options) => {
    sent.push({ endpoint: url.split("/").pop(), payload: JSON.parse(options.body) });
    return { ok: upstreamStatus === 200, status: upstreamStatus, text: async () => JSON.stringify(body) };
  });
  const req = { user: employee, params: { id: String(invoice._id) } };

  let res = response();
  invoice.items[0].salesTaxApplicable = 0.18;
  await publishInvoice(req, res);
  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /Item 1.*0\.19/);
  assert.equal(sent.length, 0);

  res = response();
  invoice.items[0].salesTaxApplicable = 0.19;
  upstreamStatus = 500;
  body = { Code: "03", error: "Requested JSON in Malformed" };
  await publishInvoice(req, res);
  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /FBR 03/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, "validateinvoicedata");
  assert.equal("petroleumLevyOn" in sent[0].payload.items[0], false);
  assert.equal("unitPrice" in sent[0].payload.items[0], false);
  assert.equal("extraTax" in sent[0].payload.items[0], false);

  res = response();
  upstreamStatus = 200;
  body = { validationResponse: { statusCode: "00", status: "Invalid", invoiceStatuses: [
    { itemSNo: "1", statusCode: "01", status: "Invalid", errorCode: "0046", error: "Provide rate." },
  ] } };
  await publishInvoice(req, res);
  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /Item 1: 0046/);
  assert.deepEqual(sent.map(({ endpoint }) => endpoint), ["validateinvoicedata", "validateinvoicedata"]);
  assert.equal(invoice.isPublished, false);
});

test("multi-item standard invoices send FBR-compatible descriptions and numeric extra tax", async () => {
  const invoice = mockOrdinaryInvoice();
  const sourceDescriptions = ['Tags 2" x 4"', 'Laminated board 1/2"', "Web fabric", 'Cordless fan "Model A"'];
  invoice.items = sourceDescriptions.map((productDescription, index) => ({
    hsCode: "4802.6200", productDescription, rate: "18%", uoM: "KG",
    quantity: 1, valueSalesExcludingST: 100, salesTaxApplicable: 18,
    totalValues: index === 3 ? 123 : 118, extraTax: index === 3 ? 5 : "",
    saleType: "Goods at standard rate (default)",
  }));

  const payloads = [];
  stub(Invoice, "findOneAndUpdate", async (_filter, update) => Object.assign(invoice, update.$set));
  stub(mongoose.model("AuditEvent"), "create", async () => ({}));
  stub(globalThis, "fetch", async (url, options) => {
    payloads.push(JSON.parse(options.body));
    const body = { validationResponse: { statusCode: "00", status: "Valid" } };
    if (url.endsWith("/postinvoicedata")) body.invoiceNumber = "test-receipt";
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  });

  const res = response();
  await publishInvoice({ user: employee, params: { id: String(invoice._id) } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0], payloads[1]);
  assert.deepEqual(payloads[0].items.map((item) => item.productDescription), [
    "Tags 2 inch x 4 inch", "Laminated board 1/2 inch", "Web fabric", "Cordless fan Model A",
  ]);
  assert.deepEqual(payloads[0].items.map((item) => item.extraTax), [0, 0, 0, 5]);
  assert.deepEqual(invoice.items.map((item) => item.productDescription), sourceDescriptions);
});

test("ordinary invoices block duplicate posts and keep incomplete receipts awaiting confirmation", async () => {
  const invoice = mockOrdinaryInvoice();
  const sent = [];
  stub(globalThis, "fetch", async (url) => {
    const posting = url.endsWith("/postinvoicedata");
    sent.push(posting);
    const body = posting ? "" : JSON.stringify({ validationResponse: { statusCode: "00", status: "Valid" } });
    return { ok: true, status: 200, text: async () => body };
  });
  const req = { user: employee, params: { id: String(invoice._id) } };
  const responses = [response(), response()];
  await Promise.all(responses.map((res) => publishInvoice(req, res)));
  assert.deepEqual(responses.map((res) => res.statusCode).sort(), [409, 502]);
  assert.equal(sent.filter(Boolean).length, 1);
  assert.equal(invoice.isPublished, false);
  assert.equal(invoice.fbrPostPending, true);
  const res = response();
  await publishInvoice(req, res);
  assert.equal(res.statusCode, 409);
  assert.equal(sent.filter(Boolean).length, 1);
});

test("an explicit FBR post rejection leaves the ordinary invoice editable", async () => {
  const invoice = mockOrdinaryInvoice();
  stub(globalThis, "fetch", async (url) => {
    const validationResponse = url.endsWith("/postinvoicedata")
      ? { statusCode: "01", status: "Invalid", errorCode: "0052", error: "Invalid HS code" }
      : { statusCode: "00", status: "Valid" };
    return { ok: true, status: 200, text: async () => JSON.stringify({ validationResponse }) };
  });
  const res = response();
  await publishInvoice({ user: employee, params: { id: String(invoice._id) } }, res);
  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /0052: Invalid HS code/);
  assert.equal(invoice.fbrPostPending, false);
  assert.equal(invoice.isPublished, false);
});

function mockOrdinaryInvoice() {
  const invoice = new Invoice({
    _id: new mongoose.Types.ObjectId(), sellerId, invoiceType: "Sale Invoice", invoiceDate: "2026-11-30",
    sellerNTNCNIC: "1234567", sellerBusinessName: "Test Seller", sellerProvince: "Sindh", sellerAddress: "Test",
    buyerNTNCNIC: "", buyerRegistrationType: "Unregistered", buyerBusinessName: "Test Buyer", buyerProvince: "Sindh", buyerAddress: "Test",
    items: [{ hsCode: "2710.1210", productDescription: "Test Product", rate: "18%", uoM: "Liter",
      quantity: 1, unitPrice: 1.026, totalValues: 1.22, valueSalesExcludingST: 1.03,
      salesTaxApplicable: 0.19, saleType: "Petroleum Products", petroleumLevyOn: 1 }],
  });
  stub(Invoice, "findById", async () => invoice);
  stub(Invoice, "updateOne", async (filter, update) => {
    const pending = filter.fbrPostPending === true;
    if (Boolean(invoice.fbrPostPending) !== pending) return { matchedCount: 0 };
    Object.assign(invoice, update.$set);
    return { matchedCount: 1 };
  });
  stub(Seller, "findById", () => ({ select: async () => ({ _id: sellerId, isActive: true, fbrToken: encryptToken(secret, context) }) }));
  return invoice;
}

let server;
after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); });
test("authenticated reference proxy enforces seller scope, fixed destinations and no credential responses", async () => {
  let currentUser = employee;
  stub(User, "findById", () => ({ select() { return this; }, populate: async () => currentUser }));
  stub(Seller, "findById", () => {
    const seller = { _id: sellerId, isActive: true, sellerProvince: "Sindh", fbrToken: encryptToken(secret, context) };
    return { then(resolve) { return Promise.resolve(seller).then(resolve); }, select: async () => seller };
  });
  let calls = 0;
  const app = express();
  app.use("/reference", createReferenceRouter({ fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url.origin, "https://gw.fbr.gov.pk");
    assert.equal(options.headers.Authorization, `Bearer ${secret}`);
    assert.equal(options.redirect, "error");
    if (url.pathname.endsWith("/SaleTypeToRate")) assert.equal(url.searchParams.get("originationSupplier"), "8");
    if (url.pathname.endsWith("/SroSchedule")) assert.equal(url.searchParams.get("origination_supplier_csv"), "8");
    return { ok: true, json: async () => [{ stateProvinceDesc: "Sindh", stateProvinceCode: 8 }] };
  } }));
  server = await new Promise((resolve) => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}/reference`;
  const headers = { Authorization: `Bearer ${jwt.sign({ _id: userId }, process.env.JWT_KEY)}` };
  assert.equal((await fetch(`${base}/provinces`)).status, 401);
  let result = await fetch(`${base}/provinces`, { headers });
  assert.equal(result.status, 200);
  const body = await result.text();
  assert.match(body, /Sindh/); assert.equal(body.includes(secret), false);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(`${base}/provinces?sellerId=${otherId}`, { headers })).status, 403);
  assert.equal((await fetch(`${base}/provinces?url=https://evil.invalid`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/provinces?sellerId=a&sellerId=b`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/constructor`, { headers })).status, 404);
  currentUser = { ...employee, sellerId: null };
  assert.equal((await fetch(`${base}/provinces`, { headers })).status, 403);
  currentUser = { ...employee, role: "admin", sellerId: null };
  assert.equal((await fetch(`${base}/provinces?sellerId=${sellerId}`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/SaleTypeToRate?sellerId=${sellerId}&transTypeId=1&originationSupplier=1`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/SroSchedule?sellerId=${sellerId}&rate_id=1`, { headers })).status, 200);
  assert.equal(calls, 6);
});

test("only admins can check a seller token and FBR failure is distinct from rejection", async (t) => {
  let currentUser = employee;
  let seller = { _id: sellerId, isActive: true, fbrToken: encryptToken(secret, context) };
  let upstreamStatus = 200;
  let upstreamData = [{ stateProvinceCode: 8, stateProvinceDesc: "Sindh" }];
  let calls = 0;
  stub(User, "findById", () => ({ select() { return this; }, populate: async () => currentUser }));
  stub(Seller, "findById", () => ({ select: async () => seller }));
  const app = express();
  app.use("/reference", createReferenceRouter({ fetchImpl: async (url, options) => {
    calls += 1;
    assert.equal(url.href, "https://gw.fbr.gov.pk/pdi/v1/provinces");
    assert.equal(options.headers.Authorization, `Bearer ${secret}`);
    return { ok: upstreamStatus === 200, status: upstreamStatus, json: async () => upstreamData };
  } }));
  const instance = await new Promise((resolve) => {
    const running = app.listen(0, "127.0.0.1", () => resolve(running));
  });
  t.after(() => new Promise((resolve) => instance.close(resolve)));
  const url = `http://127.0.0.1:${instance.address().port}/reference/token-status?sellerId=${sellerId}`;
  const headers = { Authorization: `Bearer ${jwt.sign({ _id: userId }, process.env.JWT_KEY)}` };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers })).status, 403);
  assert.equal(calls, 0);

  currentUser = { ...employee, role: "admin" };
  async function expectStatus(status) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { success: true, status });
  }
  await expectStatus("active");
  upstreamStatus = 401;
  await expectStatus("rejected");
  upstreamStatus = 503;
  await expectStatus("unavailable");
  upstreamStatus = 200;
  upstreamData = { error: secret };
  await expectStatus("unavailable");
  seller = { ...seller, fbrToken: null };
  await expectStatus("missing");
  seller = { ...seller, fbrToken: "invalid-envelope" };
  await expectStatus("unreadable");
  seller = { ...seller, isActive: false };
  await expectStatus("seller-inactive");
  assert.equal(calls, 4);
});

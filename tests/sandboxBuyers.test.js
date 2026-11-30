import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import SandboxBuyer from "../models/sandboxBuyer.js";
import SandboxSeller from "../models/sandboxSeller.js";
import {
  createSandboxBuyer,
  deleteSandboxSeller,
  getSandboxBuyers,
  updateSandboxBuyer,
} from "../controller/sandboxController.js";

const sellerId = new mongoose.Types.ObjectId();
const buyerId = new mongoose.Types.ObjectId();
const userId = new mongoose.Types.ObjectId();
const buyerFields = {
  buyerNTNCNIC: "1234567",
  buyerBusinessName: "Sandbox Buyer",
  buyerProvince: "Sindh",
  buyerAddress: "Karachi",
  buyerRegistrationType: "Registered",
  invoiceRefNo: "",
};

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("sandbox buyers can be added once without a seller and listed through the shared directory", async (t) => {
  const saved = { _id: buyerId, ...buyerFields, createdBy: userId };
  let duplicate = false;
  t.mock.method(SandboxBuyer, "exists", async (filter) => {
    assert.deepEqual(filter, { buyerNTNCNIC: buyerFields.buyerNTNCNIC });
    return duplicate;
  });
  t.mock.method(SandboxBuyer, "create", async (data) => {
    assert.deepEqual(data, { ...buyerFields, createdBy: userId });
    assert.equal(new SandboxBuyer(data).validateSync(), undefined);
    duplicate = true;
    return saved;
  });
  t.mock.method(SandboxBuyer, "find", (filter) => {
    assert.deepEqual(filter, {});
    return { sort: async () => [saved, { ...saved, sellerId }] };
  });
  t.mock.method(SandboxSeller, "exists", async () => true);

  const req = { params: {}, user: { _id: userId }, body: buyerFields };
  const created = response();
  await createSandboxBuyer(req, created);
  assert.equal(created.statusCode, 201);
  const repeated = response();
  await createSandboxBuyer({ ...req, params: { sellerId: String(sellerId) } }, repeated);
  assert.equal(repeated.statusCode, 409);

  for (const params of [{}, { sellerId: String(sellerId) }]) {
    const list = response();
    await getSandboxBuyers({ params }, list);
    assert.deepEqual(list.body.data, [saved, { ...saved, sellerId }]);
  }
});

test("sandbox seller removal preserves buyers that were saved under that seller", async (t) => {
  t.mock.method(SandboxSeller, "findByIdAndDelete", async () => ({ _id: sellerId }));
  const oldCascade = t.mock.method(SandboxBuyer, "deleteMany", async () => ({}));
  const listBuyers = t.mock.method(SandboxBuyer, "find", () => ({
    sort: async () => [{ _id: buyerId, sellerId, ...buyerFields }],
  }));

  const removed = response();
  await deleteSandboxSeller({ params: { sellerId: String(sellerId) } }, removed);
  assert.equal(removed.statusCode, 200);
  assert.equal(oldCascade.mock.callCount(), 0);
  const list = response();
  await getSandboxBuyers({ params: {} }, list);
  assert.equal(list.body.data[0]._id, buyerId);
  assert.deepEqual(listBuyers.mock.calls[0].arguments, [{}]);
});

test("editing a legacy buyer checks new NTN values against the shared directory", async (t) => {
  const legacy = { ...buyerFields, sellerId, save: async () => {} };
  t.mock.method(SandboxBuyer, "findById", async () => legacy);
  const lookup = t.mock.method(SandboxBuyer, "exists", async ({ buyerNTNCNIC }) => buyerNTNCNIC === "7654321");
  const edit = async (body) => {
    const res = response();
    await updateSandboxBuyer({ params: { buyerId: String(buyerId) }, body }, res);
    return res;
  };

  const unchangedIdentity = await edit({ ...buyerFields, buyerBusinessName: "Renamed Buyer" });
  assert.equal(unchangedIdentity.statusCode, 200);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(legacy.sellerId, sellerId);

  assert.equal((await edit({ ...buyerFields, buyerNTNCNIC: "7654321" })).statusCode, 409);
  assert.equal((await edit({ ...buyerFields, buyerNTNCNIC: "2345678" })).statusCode, 200);
  assert.equal(legacy.sellerId, undefined);
});

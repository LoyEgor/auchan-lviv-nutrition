#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { applyPlan, DEFAULT_MAX_AGE_MS, planEdits } from "./cart-plan.mjs";

const DRIVERS = { glovo: "SHOPPING_GLOVO_UI", zakaz: "SHOPPING_ZAKAZ_UI" };
const CAPABILITY = "exact-submit-v1";
const HELP = `shopper-checkout stage|submit|reconcile < request.json

One JSON request and one result. The local Pages server owns authorization and invokes this worker.
Configure SHOPPING_GLOVO_UI or SHOPPING_ZAKAZ_UI with the absolute path of a trusted ESM shopper adapter.
The adapter exports capability="${CAPABILITY}" and openShopper({store}) for the authenticated local shopper UI.
Without that capability checkout is blocked.

readCart() returns the cart planner's read-back plus store, open, available and opaque account,
destination, payment and fulfillment bindings. apply(edit, initial) compares scope and prior quantity
before making a reversible cart edit. review() returns the same bindings, the exact payable currency,
items by SKU and quantity, fees, subtotal, discount and total in minor units, payable=true,
feesComplete=true, and the merchant's offer and expiry in epoch milliseconds. No credentials or addresses.

submit({attempt, offer, expiresAt, material}) must use a merchant action bound to those exact terms
and a merchant idempotency key for the attempt, including across browser transport retries.
reconcile({attempt, material}) reads merchant history without submission. Only an authoritative
receipt for that attempt and amount permits paid. Missing or ambiguous receipts remain unknown.
`;
const minor = value => Number.isSafeInteger(value) && value >= 0;
const label = value => typeof value === "string" && value.trim() && value.length <= 120 && !/[\r\n]/.test(value);
const binding = value => typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
const ordered = (items, key) => [...items].sort((a, b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
const stopped = state => ({ state });

function availability(view) {
  if (view?.open === false) return "closed";
  if (view?.available === false) return "unavailable";
  if (view?.open !== true || view?.available !== true) return "unverified";
  return null;
}

function quote(view, vendor, store) {
  const status = availability(view);
  if (status) return stopped(status);
  const { account, destination, payment, fulfillment, currency, subtotal, discount, fees, total, items, offer, expiresAt } = view;
  if (view.store !== store || view.payable !== true || view.feesComplete !== true ||
      ![account, destination, payment, fulfillment].every(binding) || !binding(offer) ||
      !["UAH", "EUR", "USD"].includes(currency) || ![subtotal, discount, total].every(minor) || total === 0 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !Array.isArray(fees) || !Array.isArray(items) ||
      !items.length || items.length > 100 || fees.length > 20 || discount > subtotal) return stopped("unverified");
  if (!items.every(line => line && label(line.sku) && label(line.title) && ["g", "pcs"].includes(line.unit) &&
      minor(line.quantity) && line.quantity > 0 && minor(line.amount)) || !fees.every(fee => fee && label(fee.label) &&
      minor(fee.amount)) || new Set(items.map(line => line.sku)).size !== items.length ||
      new Set(fees.map(fee => fee.label)).size !== fees.length || items.reduce((sum, line) => sum + line.amount, 0) !== subtotal ||
      subtotal - discount + fees.reduce((sum, fee) => sum + fee.amount, 0) !== total) return stopped("unverified");
  return { state: "ready", offer, expiresAt: Math.min(expiresAt, Date.now() + DEFAULT_MAX_AGE_MS), material: {
    vendor, store, account, destination, payment, fulfillment, currency, subtotal, discount, total,
    items: ordered(items.map(({ sku, title, unit, quantity, amount }) => ({ sku, title, unit, quantity, amount })), "sku"),
    fees: ordered(fees.map(({ label, amount }) => ({ label, amount })), "label"),
  } };
}

function cartItems(lines) {
  return ordered(lines.map(({ sku, unit, qty }) => ({ sku, unit: unit === "kg" ? "g" : unit,
    quantity: unit === "kg" ? Math.round(qty * 1000) : qty })), "sku");
}

async function stage(ui, vendor, selection) {
  const initial = await ui.readCart();
  const status = availability(initial);
  if (status) return stopped(status);
  if (initial.store !== selection.store || !binding(initial.account) || !binding(initial.destination) ||
      !binding(initial.payment) || !binding(initial.fulfillment) || !Array.isArray(initial.lines) ||
      Date.parse(initial.capturedAt) > Date.now() || !Array.isArray(selection.edits) || !selection.edits.length) return stopped("unverified");
  const planned = planEdits({ readBack: initial, request: selection, catalog: selection.catalog });
  if (!planned.ok) return stopped("cart_changed");
  const applied = await applyPlan(planned.plan, { apply: edit => ui.apply(edit, initial), readBack: () => ui.readCart() },
    { current: initial, dryRun: false });
  const cart = applied.final ?? initial;
  if (!applied.ok || !applied.verification?.ok) return stopped(availability(cart) ?? "cart_changed");
  if (availability(cart) || cart.store !== selection.store) return stopped(availability(cart) ?? "changed");
  const edited = new Set(planned.plan.edits.map(edit => edit.sku));
  const expected = [...planned.plan.before.filter(line => !edited.has(line.sku)), ...planned.plan.edits.filter(edit => edit.to > 0)
    .map(edit => ({ sku: edit.sku, unit: edit.unit, amount: edit.to }))];
  const actual = cartItems(cart.lines);
  const quantities = ordered(expected.map(({ sku, unit, amount }) => ({ sku, unit, quantity: amount })), "sku");
  if (!isDeepStrictEqual(actual, quantities)) return stopped("cart_changed");
  const current = quote(await ui.review(), vendor, selection.store);
  if (current.state !== "ready") return current;
  if (["account", "destination", "payment", "fulfillment"].some(key =>
      initial[key] !== cart[key] || cart[key] !== current.material[key])) return stopped("changed");
  const lines = current.material.items.map(({ amount, title, ...line }) => line);
  return isDeepStrictEqual(lines, actual) ? current : stopped("cart_changed");
}

function receipt(result, attempt, material, operation) {
  if (result?.attempt !== attempt) return stopped("unknown");
  if (result.state === "paid" && binding(result.reference) &&
      result.total === material.total && result.currency === material.currency) {
    return { state: "paid", receipt: { reference: result.reference, attempt, total: result.total, currency: result.currency } };
  }
  const definitive = operation === "reconcile" ? ["challenge", "declined"] : ["challenge", "declined", "changed", "closed", "unavailable"];
  return stopped(definitive.includes(result.state) ? result.state : "unknown");
}

async function run(action, input) {
  const { vendor, selection, attempt, approved, expiresAt } = input;
  const driverPath = Object.hasOwn(DRIVERS, vendor) && process.env[DRIVERS[vendor]];
  if (!driverPath || !isAbsolute(driverPath)) return stopped("unsupported");
  const driver = await import(pathToFileURL(driverPath));
  if (driver.capability !== CAPABILITY) return stopped("unsupported");
  const ui = await driver.openShopper({ store: action === "stage" ? selection.store : approved.store });
  try {
    if (action === "stage") return await stage(ui, vendor, selection);
    if (action === "reconcile") return receipt(await ui.reconcile({ attempt, material: approved }), attempt, approved, action);
    if (Date.now() >= expiresAt) return stopped("expired");
    const fresh = quote(await ui.review(), vendor, approved.store);
    if (fresh.state !== "ready") return fresh;
    if (!isDeepStrictEqual(fresh.material, approved)) return stopped("changed");
    const deadline = Math.min(fresh.expiresAt, expiresAt);
    if (Date.now() >= deadline) return stopped("expired");
    return receipt(await ui.submit({ attempt, offer: fresh.offer, expiresAt: deadline, material: approved }), attempt, approved, action);
  } finally {
    await ui.close?.();
  }
}

const action = process.argv[2];
if (!action || action === "--help") {
  process.stdout.write(HELP);
} else {
  try {
    if (!["stage", "submit", "reconcile"].includes(action)) throw new Error("unknown checkout operation");
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const result = await run(action, JSON.parse(Buffer.concat(chunks)));
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stdout.write(JSON.stringify(stopped(action === "stage" ? "unverified" : "unknown")) + "\n");
  }
}

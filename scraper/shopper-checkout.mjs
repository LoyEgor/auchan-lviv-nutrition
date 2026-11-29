#!/usr/bin/env node

import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { applyPlan, DEFAULT_MAX_AGE_MS, planEdits } from "./cart-plan.mjs";

const DRIVERS = { glovo: "SHOPPING_GLOVO_UI", zakaz: "SHOPPING_ZAKAZ_UI" };
const CAPABILITY = "exact-submit-v1";
const HELP = `shopper-checkout stage|submit|reconcile < request.json

Read-only, for Glovo and Zakaz. Open the merchant checkout yourself and copy only the cart summary:
{"vendor":"glovo","selection":{"id":"basket-1","store":"store-1","observation":{
  "capturedAt":"<current ISO time>","open":true,"available":true,"feesComplete":true,
  "currency":"UAH","subtotal":10000,"discount":500,"fees":[{"label":"Delivery","amount":2500}],
  "total":12000,"items":[{"title":"Tea","unit":"pcs","quantity":2,"amount":10000}]}}}
Use minor units for every amount, line totals for the shown quantities, and g for weighed goods.
Include every displayed fee after choosing delivery in the merchant UI. A closed store or unavailable
delivery can be recorded with open=false or available=false. The capture is a snapshot, with no Pay
action. Glovo can adjust the capture amount. For Zakaz the final amount follows picking.

To compare the snapshot with an order, read the merchant's order details and receipt in your account.
Supply vendor, approved (material from stage), and history:
{"capturedAt":"<current ISO time>","reference":"<confirmation order number>","entries":[
  {"reference":"<order number from history>","state":"settled","currency":"UAH","total":12000}]}
Use settled only for an explicitly paid receipt, pending for an unsettled order, or cancelled.
References are case-sensitive (omit a leading #). A match is an operator observation and never
authorizes payment or resolves a submitted attempt. Provide no addresses, payment links or secrets.

The exact-submit route requires a separately deployed, trusted adapter. No adapter is shipped for
either merchant. SHOPPING_GLOVO_UI and SHOPPING_ZAKAZ_UI identify an absolute ESM path whose adapter
exports capability="${CAPABILITY}" and openShopper({store}). Pages owns authorization.

readCart() returns a fresh cart planner read-back plus store, open, available and opaque account,
destination, payment and fulfillment bindings. apply(edit, initial) checks availability, scope and prior
quantity at the edit. review() returns the same bindings, the currency, items by SKU and quantity, fees,
subtotal, discount and total in minor units, payable=true, feesComplete=true, and the merchant's offer
and expiresAt in epoch milliseconds. Use pricing="fixed" only for a merchant-guaranteed exact charge,
or pricing="conditional" for an adjustable total. Include orderingCutoffAt in either view when the
merchant provides an absolute ordering cutoff in epoch milliseconds. No credentials or addresses.

submit({attempt, offer, expiresAt, material}) must use a merchant action bound to those exact terms
and a merchant idempotency key for the attempt, including across browser transport retries. It must
check availability and expiry at submission.
reconcile({attempt, material}) reads merchant history without submission. Only an authoritative
receipt for that attempt and amount permits paid. Missing or ambiguous receipts remain unknown.
`;
const minor = value => Number.isSafeInteger(value) && value >= 0;
const label = value => typeof value === "string" && value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
const binding = value => typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
const orderRef = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const ordered = (items, key) => [...items].sort((a, b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
const stopped = state => ({ state });
const SCOPE = ["store", "account", "destination", "payment", "fulfillment"];

function availability(view, cutoff = Infinity, now = Date.now()) {
  if (view?.open === false) return "closed";
  if (view?.available === false) return "unavailable";
  if (view?.open !== true || view?.available !== true) return "unverified";
  if (view.orderingCutoffAt !== undefined && !Number.isSafeInteger(view.orderingCutoffAt)) return "unverified";
  if (Math.min(cutoff, view.orderingCutoffAt ?? Infinity) <= now) return "closed";
  return null;
}

function storefrontStatus(view, scope, cutoff, now) {
  return availability(view, cutoff, now) ?? (SCOPE.some(key => view[key] !== scope[key]) ? "changed" : null);
}

function amounts(view, exact) {
  const { currency, subtotal, discount, fees, total, items } = view;
  if (!["UAH", "EUR", "USD"].includes(currency) || ![subtotal, discount, total].every(minor) || total === 0 ||
      !Array.isArray(fees) || !Array.isArray(items) || !items.length || items.length > 100 || fees.length > 20 ||
      discount > subtotal || !items.every(line => line && label(line.title) && ["g", "pcs"].includes(line.unit) &&
      minor(line.quantity) && line.quantity > 0 && minor(line.amount) && (!exact || label(line.sku))) ||
      !fees.every(fee => fee && label(fee.label) && minor(fee.amount)) ||
      (exact && new Set(items.map(line => line.sku)).size !== items.length) ||
      new Set(fees.map(fee => fee.label)).size !== fees.length || items.reduce((sum, line) => sum + line.amount, 0) !== subtotal ||
      subtotal - discount + fees.reduce((sum, fee) => sum + fee.amount, 0) !== total) return null;
  const lines = items.map(({ sku, title, unit, quantity, amount }) => ({ title, unit, quantity, amount, ...(exact ? { sku } : {}) }));
  return { currency, subtotal, discount, total, items: exact ? ordered(lines, "sku") : lines,
    fees: ordered(fees.map(({ label, amount }) => ({ label, amount })), "label"),
  };
}

function quote(view, vendor, scope, cutoff) {
  const now = Date.now();
  const status = storefrontStatus(view, scope, cutoff, now);
  if (status) return stopped(status);
  const { store, account, destination, payment, fulfillment, offer, expiresAt, pricing } = view;
  if (pricing === "conditional") return stopped("conditional");
  const totals = amounts(view, true);
  if (!totals || pricing !== "fixed" || view.payable !== true || view.feesComplete !== true ||
      ![account, destination, payment, fulfillment].every(binding) || !binding(offer) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) return stopped("unverified");
  return { state: "ready", offer, expiresAt: Math.min(expiresAt, now + DEFAULT_MAX_AGE_MS, cutoff, view.orderingCutoffAt ?? Infinity), material: {
    vendor, store, account, destination, payment, fulfillment, pricing, ...totals,
  } };
}

function captureExpiry(capturedAt) {
  const time = typeof capturedAt === "string" ? Date.parse(capturedAt) : NaN;
  const now = Date.now();
  return time <= now && time + DEFAULT_MAX_AGE_MS > now ? time + DEFAULT_MAX_AGE_MS : 0;
}

function observe({ store, observation, edits }, vendor) {
  const expiresAt = captureExpiry(observation?.capturedAt);
  if (!expiresAt || !orderRef(store) || edits !== undefined) return stopped("unverified");
  const status = availability(observation);
  if (status) return stopped(status);
  const totals = amounts(observation, false);
  if (!totals || observation.feesComplete !== true) return stopped("unverified");
  return { state: "observed", expiresAt: Math.min(expiresAt, observation.orderingCutoffAt ?? Infinity),
    material: { vendor, store, source: "shopper", ...totals } };
}

function compareHistory(vendor, approved, history) {
  if (approved?.source !== "shopper" || approved.vendor !== vendor || !amounts(approved, false) ||
      !captureExpiry(history?.capturedAt) || !orderRef(history.reference) ||
      !Array.isArray(history.entries) || history.entries.length > 100) return stopped("unknown");
  const matches = history.entries.filter(entry => entry?.reference === history.reference);
  if (matches.length !== 1) return stopped("unknown");
  const [entry] = matches;
  if (["cancelled", "pending"].includes(entry.state)) return stopped(entry.state);
  if (entry.state !== "settled" || !minor(entry.total) || !["UAH", "EUR", "USD"].includes(entry.currency)) return stopped("unknown");
  return stopped(entry.total === approved.total && entry.currency === approved.currency ? "matches" : "different_total");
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
  let cutoff = initial.orderingCutoffAt ?? Infinity;
  const checkCart = view => {
    const current = storefrontStatus(view, initial, cutoff);
    if (!current) cutoff = Math.min(cutoff, view.orderingCutoffAt ?? Infinity);
    return current;
  };
  let blocked;
  const applied = await applyPlan(planned.plan, {
    async apply(edit) {
      blocked = checkCart(await ui.readCart());
      return blocked ? { ok: false } : ui.apply(edit, initial);
    },
    readBack: () => ui.readCart(),
  }, { current: initial, dryRun: false });
  const cart = applied.final ?? initial;
  const finalStatus = blocked ?? checkCart(cart);
  if (finalStatus) return stopped(finalStatus);
  if (!applied.ok || !applied.verification?.ok) return stopped("cart_changed");
  const edited = new Set(planned.plan.edits.map(edit => edit.sku));
  const expected = [...planned.plan.before.filter(line => !edited.has(line.sku)), ...planned.plan.edits.filter(edit => edit.to > 0)
    .map(edit => ({ sku: edit.sku, unit: edit.unit, amount: edit.to }))];
  const actual = cartItems(cart.lines);
  const quantities = ordered(expected.map(({ sku, unit, amount }) => ({ sku, unit, quantity: amount })), "sku");
  if (!isDeepStrictEqual(actual, quantities)) return stopped("cart_changed");
  const current = quote(await ui.review(), vendor, initial, cutoff);
  if (current.state !== "ready") return current;
  const lines = current.material.items.map(({ amount, title, ...line }) => line);
  return isDeepStrictEqual(lines, actual) ? current : stopped("cart_changed");
}

function receipt(result, attempt, material, operation) {
  if (result?.attempt !== attempt) return stopped("unknown");
  if (result.state === "paid" && binding(result.reference) &&
      result.total === material.total && result.currency === material.currency) {
    return { state: "paid", receipt: { reference: result.reference, attempt, total: result.total, currency: result.currency } };
  }
  const definitive = operation === "reconcile" ? ["challenge", "declined"] :
    ["challenge", "declined", "changed", "closed", "unavailable", "expired"];
  return stopped(definitive.includes(result.state) ? result.state : "unknown");
}

async function run(action, input) {
  const { vendor, selection, attempt, approved, expiresAt, history } = input;
  if (!Object.hasOwn(DRIVERS, vendor)) return stopped("unsupported");
  if (action === "stage" && selection && Object.hasOwn(selection, "observation")) return observe(selection, vendor);
  if (action === "reconcile" && Object.hasOwn(input, "history")) return compareHistory(vendor, approved, history);
  if (approved?.source === "shopper") return stopped(action === "submit" ? "unsupported" : "unknown");
  const driverPath = process.env[DRIVERS[vendor]];
  if (!driverPath || !isAbsolute(driverPath)) return stopped("unsupported");
  const driver = await import(pathToFileURL(driverPath));
  if (driver.capability !== CAPABILITY) return stopped("unsupported");
  const ui = await driver.openShopper({ store: action === "stage" ? selection.store : approved.store });
  try {
    if (action === "stage") return await stage(ui, vendor, selection);
    if (action === "reconcile") return receipt(await ui.reconcile({ attempt, material: approved }), attempt, approved, action);
    if (!Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) return stopped("expired");
    const cart = await ui.readCart();
    const status = storefrontStatus(cart, approved);
    if (status) return stopped(status);
    const fresh = quote(await ui.review(), vendor, approved, cart.orderingCutoffAt ?? Infinity);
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

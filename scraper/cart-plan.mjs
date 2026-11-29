// Zakaz cart edit batch planner + verifier + fixture rehearsal.
//
// Given a current cart+slot read-back and explicit edits by SKU (remove, set
// quantity), produce one immutable, minimal, ordered edit plan with stable IDs;
// apply it sequentially through an adapter, take one final read-back and prove
// every intended change landed with no collateral. Fails closed on anything
// ambiguous. Never logs in, never touches checkout, payment or a submitted order,
// never reorders one. Read-only by default (`plan`, `verify`, dry-run apply).
//
// Modes, stated in every result:
//   fixture-rehearsal — locally verified against an in-memory fixture cart.
//   assisted-live     — an already-authorized operator supplies read-backs and
//                       performs the edits; this tool only plans and verifies.
//                       Nothing here is verified against the live store.
// Run with --help for usage.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { SCRAPER_DIR } from "./lib.mjs";

const FIXTURES = join(SCRAPER_DIR, "fixtures");
export const DEFAULT_MAX_AGE_MS = 120_000;
const RESERVATION_NOTE = "none: stock, prices and slots are not held between read-back and apply";

const HELP = `cart-plan — plan, apply and verify a Zakaz cart edit batch (no login, checkout or payment)

Usage:
  node scraper/cart-plan.mjs plan --readback <f> --request <f> [--catalog <order-prep.json>]
                                  [--max-age-sec N] [--fixture]
  node scraper/cart-plan.mjs verify --plan <f> --readback <final-f> [--ack reprice:SKU|reprice:*]...
  node scraper/cart-plan.mjs rehearse [--n 30] [--cold 10]

Read-back (operator-supplied, current cart only; a submitted order is refused):
  {"kind":"cart","capturedAt":"<ISO>","selectedSlotId":"s1",
   "slots":[{"id":"s1","date":"…","window":"10:00-12:00","available":true}],
   "lines":[{"sku":"37815","title":"…","unit":"pcs"|"kg","qty":2,"price":93.5,
             "stock":"in_stock","step":0.1}]}         (kg lines: qty and step in kg)
Request: {"edits":[{"op":"remove","sku":"…"},{"op":"set","sku":"…","quantity":600,"unit":"g"}]}
  units: pcs for piece goods; g or kg for weighed goods — a mismatch fails closed.
  A set for a SKU not in the cart needs exactly one matching candidate in --catalog
  (order-prep JSON output).

plan     read-only; prints {ok, plan|errors}. Fails closed on stale read-back (default
         120 s; --fixture stamps a fixture read-back as captured now), duplicate or
         missing SKUs, unit/step mismatch, out-of-stock increases, unknown adds.
verify   assisted-live: after the operator applied plan.edits in order, give the ONE
         final cart+slot read-back; prints which edits landed, collateral, reprices
         (need --ack), slot status. Replaying the plan against a cart where it already
         landed yields alreadyApplied, never a double edit.
rehearse fixture-rehearsal of the scenarios (happy, replay, conflict, reprice, ambiguous,
         unit mismatch, store cap, slot lost) plus cold/warm p50/p95 timings.

Operator loop (assisted-live): 1 read-back → plan → apply edits in plan order in the
authorized session → 1 final read-back → verify. Freshness is exact (timestamps) but
${RESERVATION_NOTE}.
`;

// ---- small helpers ---------------------------------------------------------

const canon = (v) =>
  Array.isArray(v)
    ? `[${v.map(canon).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
      : JSON.stringify(v);
const hash = (v) => createHash("sha256").update(canon(v)).digest("hex");

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// Weighed goods are kept in integer grams so 0.1 kg steps never drift.
const lineUnit = (u) => (u === "kg" ? "g" : u === "pcs" ? "pcs" : null);
function toAmount(qty, unit) {
  if (typeof qty !== "number" || !Number.isFinite(qty) || qty < 0) return null;
  if (unit === "pcs") return Number.isInteger(qty) ? qty : null;
  if (unit === "kg") {
    const g = Math.round(qty * 1000);
    return Math.abs(g - qty * 1000) < 1e-6 ? g : null;
  }
  if (unit === "g") return Number.isInteger(qty) ? qty : null;
  return null;
}
// Request unit → the line's canonical unit; pcs vs weight never converts.
const requestUnitFits = (reqUnit, canonUnit) =>
  canonUnit === "pcs" ? reqUnit === "pcs" : canonUnit === "g" ? reqUnit === "g" || reqUnit === "kg" : false;

// Index a read-back; any line without a SKU or a SKU on two lines fails closed,
// since no-collateral could not be proven for it.
function indexReadBack(rb, label, errors) {
  const map = new Map();
  if (!rb || rb.kind !== "cart") {
    errors.push(`${label}: kind must be "cart" (submitted orders are never edited or reordered)`);
    return map;
  }
  for (const [i, l] of (rb.lines || []).entries()) {
    if (typeof l.sku !== "string" || !l.sku) { errors.push(`${label}: line ${i} has no sku`); continue; }
    if (map.has(l.sku)) { errors.push(`${label}: sku ${l.sku} on more than one line (ambiguous)`); continue; }
    const unit = lineUnit(l.unit);
    const amount = unit ? toAmount(l.qty, l.unit) : null;
    if (amount == null) { errors.push(`${label}: sku ${l.sku} has unusable qty/unit ${l.qty} ${l.unit}`); continue; }
    map.set(l.sku, { ...l, canonUnit: unit, amount, stepAmount: l.step != null ? toAmount(l.step, l.unit) : null });
  }
  return map;
}

const slotState = (rb) => {
  const sel = rb?.selectedSlotId ?? null;
  const slot = (rb?.slots || []).find((s) => s.id === sel) || null;
  return { selectedSlotId: sel, available: slot ? slot.available === true : false, anyAvailable: (rb?.slots || []).some((s) => s.available === true) };
};

// Order-prep JSON output (or a bare candidate array) → sku → candidates.
function catalogIndex(catalog) {
  const list = Array.isArray(catalog) ? catalog : (catalog?.needs || []).flatMap((n) => n.candidates || []);
  const map = new Map();
  for (const c of list) if (c?.sku) map.set(c.sku, [...(map.get(c.sku) || []), c]);
  return map;
}

// ---- planning ----------------------------------------------------------------

/**
 * Build the immutable plan. Returns {ok:true, plan} or {ok:false, errors}.
 * Edit order: removes, then sets, each by SKU — deterministic for the same inputs.
 */
export function planEdits({ readBack, request, catalog = null, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, mode = "assisted-live", requireAvailableSlot = true }) {
  const errors = [];
  const captured = Date.parse(readBack?.capturedAt ?? "");
  if (!Number.isFinite(captured)) errors.push("read-back: capturedAt (ISO time) is required");
  else if (now - captured > maxAgeMs) errors.push(`read-back is ${Math.round((now - captured) / 1000)} s old (max ${maxAgeMs / 1000} s): take a fresh one`);
  const lines = indexReadBack(readBack, "read-back", errors);
  const slot = slotState(readBack);
  if (requireAvailableSlot && !slot.available)
    errors.push(slot.anyAvailable ? `selected slot ${slot.selectedSlotId ?? "(none)"} is not available; choose an available one first` : "no delivery slot is available for this address");

  const forbidden = ["orderId", "fromOrder", "reorder", "repeatOrder"];
  for (const k of forbidden) if (request && k in request) errors.push(`request.${k}: reordering or editing a submitted order is not supported`);
  const cat = catalogIndex(catalog);
  const seen = new Set();
  const edits = [];
  const noops = [];
  for (const [i, e] of (request?.edits || []).entries()) {
    const where = `edit ${i}`;
    if (forbidden.some((k) => k in e)) { errors.push(`${where}: order-derived edits are not supported`); continue; }
    if (typeof e.sku !== "string" || !e.sku) { errors.push(`${where}: sku is required (no title matching)`); continue; }
    if (seen.has(e.sku)) { errors.push(`${where}: sku ${e.sku} edited twice (ambiguous)`); continue; }
    seen.add(e.sku);
    const line = lines.get(e.sku);
    if (e.op === "remove") {
      if (!line) { noops.push({ sku: e.sku, op: "remove", reason: "not in cart" }); continue; }
      edits.push({ op: "remove", sku: e.sku, title: line.title, unit: line.canonUnit, from: line.amount, to: 0, priceSeen: line.price ?? null });
      continue;
    }
    if (e.op !== "set") { errors.push(`${where}: op must be remove or set`); continue; }
    let base = line;
    let add = null;
    if (!line) {
      const cands = cat.get(e.sku) || [];
      if (cands.length !== 1) { errors.push(`${where}: sku ${e.sku} not in cart and ${cands.length ? "matches several" : "has no"} catalog candidate`); continue; }
      const c = cands[0];
      if (c.inStock === false || c.cart === false) { errors.push(`${where}: sku ${e.sku} is not available for the cart`); continue; }
      const u = lineUnit(c.unit);
      if (!u) { errors.push(`${where}: sku ${e.sku} catalog unit ${c.unit} unknown`); continue; }
      const stepAmount = c.pack?.step != null ? toAmount(c.pack.step, c.unit) : null;
      base = { title: c.title, canonUnit: u, amount: 0, stepAmount, price: c.price ?? null, stock: c.stock ?? null };
      add = { title: c.title, unit: c.unit, price: c.price ?? null, ean: c.ean ?? null, url: c.url ?? null };
    }
    if (!requestUnitFits(e.unit, base.canonUnit)) {
      errors.push(`${where}: sku ${e.sku} is sold by ${base.canonUnit === "g" ? "weight (g/kg)" : "piece (pcs)"}, request says ${e.unit}`);
      continue;
    }
    const to = toAmount(e.quantity, e.unit);
    if (to == null) { errors.push(`${where}: quantity ${e.quantity} ${e.unit} is not a valid amount`); continue; }
    if (base.stepAmount && to % base.stepAmount !== 0) { errors.push(`${where}: ${e.quantity} ${e.unit} is not a multiple of the step`); continue; }
    if (to === base.amount) { noops.push({ sku: e.sku, op: "set", reason: "already at quantity" }); continue; }
    if (to > base.amount && base.stock === "out_of_stock") { errors.push(`${where}: sku ${e.sku} is out of stock`); continue; }
    edits.push({ op: to === 0 ? "remove" : "set", sku: e.sku, title: base.title, unit: base.canonUnit, from: base.amount, to, priceSeen: base.price ?? null, ...(add ? { add } : {}) });
  }
  if (errors.length) return { ok: false, mode, errors };

  edits.sort((a, b) => (a.op === b.op ? (a.sku < b.sku ? -1 : 1) : a.op === "remove" ? -1 : 1));
  const before = [...lines.values()].map((l) => ({ sku: l.sku, unit: l.canonUnit, amount: l.amount, price: l.price ?? null }));
  const planId = `p-${hash({ before, slot, edits }).slice(0, 16)}`;
  const plan = {
    planId,
    mode,
    edits: edits.map((e, seq) => ({ id: `e-${hash({ planId, ...e }).slice(0, 10)}`, seq: seq + 1, ...e })),
    noops,
    before,
    slot,
    freshness: { readBackCapturedAt: readBack.capturedAt, plannedAt: new Date(now).toISOString(), ageMsAtPlan: now - captured, maxAgeMs, reservation: RESERVATION_NOTE },
  };
  return { ok: true, plan: deepFreeze(plan) };
}

// ---- verification (one final read-back) ---------------------------------------

export function verifyPlan(plan, finalReadBack, { ack = [] } = {}) {
  const errors = [];
  const fin = indexReadBack(finalReadBack, "final read-back", errors);
  const amt = (sku) => fin.get(sku)?.amount ?? 0;
  const touched = new Map(plan.edits.map((e) => [e.sku, e]));
  const landed = [];
  const notApplied = [];
  const mismatched = [];
  for (const e of plan.edits) {
    const a = amt(e.sku);
    if (a === e.to) landed.push(e.id);
    else if (a === e.from) notApplied.push(e.id);
    else mismatched.push({ id: e.id, sku: e.sku, expected: e.to, actual: a, unit: e.unit });
  }
  const collateral = [];
  const beforeBySku = new Map(plan.before.map((l) => [l.sku, l]));
  for (const l of plan.before) {
    if (touched.has(l.sku)) continue;
    if (amt(l.sku) !== l.amount) collateral.push({ sku: l.sku, before: l.amount, after: amt(l.sku), unit: l.unit });
  }
  for (const [sku, l] of fin) if (!beforeBySku.has(sku) && !touched.has(sku)) collateral.push({ sku, before: 0, after: l.amount, unit: l.canonUnit });
  const repriced = [];
  for (const [sku, l] of fin) {
    const was = touched.get(sku)?.priceSeen ?? beforeBySku.get(sku)?.price ?? null;
    if (was != null && l.price != null && l.price !== was) repriced.push({ sku, was, now: l.price, acked: ack.includes(`reprice:${sku}`) || ack.includes("reprice:*") });
  }
  const s = slotState(finalReadBack);
  const slotOk = s.selectedSlotId === plan.slot.selectedSlotId && s.available;
  const captured = Date.parse(finalReadBack?.capturedAt ?? "");
  if (!Number.isFinite(captured) || captured < Date.parse(plan.freshness.readBackCapturedAt)) errors.push("final read-back must be newer than the plan's read-back");
  const ok = !errors.length && !notApplied.length && !mismatched.length && !collateral.length && repriced.every((r) => r.acked) && slotOk;
  return {
    ok,
    planId: plan.planId,
    mode: plan.mode,
    landed,
    notApplied,
    mismatched,
    collateral,
    repriced,
    slot: { ...s, ok: slotOk },
    errors,
    freshness: { finalCapturedAt: finalReadBack?.capturedAt ?? null, reservation: RESERVATION_NOTE },
  };
}

// ---- apply through an adapter --------------------------------------------------

/**
 * adapter: {kind, readBack(): Promise<readBack>, apply(edit): Promise<{ok, error?}>}.
 * dryRun (default) makes no adapter call. `current` is a read-back already in hand
 * (a replay's previous final); without it the plan's own read-back is the base.
 * Preflight refuses the whole batch on a conflict or unacknowledged reprice, so a
 * partial batch only happens when the store itself rejects an edit mid-way.
 */
export async function applyPlan(plan, adapter, { dryRun = true, current = null, ack = [], now = Date.now() } = {}) {
  const t0 = performance.now();
  const crossings = { editCalls: 0, readBacks: 0 };
  const done = (extra) => ({ planId: plan.planId, mode: plan.mode, dryRun, crossings: { ...crossings, browser: crossings.editCalls + crossings.readBacks }, ms: +(performance.now() - t0).toFixed(3), ...extra });
  if (dryRun) return done({ ok: true, wouldApply: plan.edits.map((e) => e.id) });

  const baseAt = Date.parse(current ? current.capturedAt : plan.freshness.readBackCapturedAt);
  if (!(now - baseAt <= plan.freshness.maxAgeMs)) return done({ ok: false, refused: "base read-back is stale or undated; take a fresh read-back and replan" });
  const errs = [];
  const cur = current ? indexReadBack(current, "current read-back", errs) : new Map(plan.before.map((l) => [l.sku, l]));
  if (errs.length) return done({ ok: false, refused: errs.join("; ") });
  const pending = [];
  const alreadyApplied = [];
  const conflicts = [];
  for (const e of plan.edits) {
    const l = cur.get(e.sku);
    const a = l?.amount ?? 0;
    if (a === e.to) { alreadyApplied.push(e.id); continue; }
    if (a !== e.from) { conflicts.push({ id: e.id, sku: e.sku, kind: "quantity", planned: e.from, found: a }); continue; }
    if (l && e.priceSeen != null && l.price != null && l.price !== e.priceSeen && !ack.includes(`reprice:${e.sku}`) && !ack.includes("reprice:*"))
      conflicts.push({ id: e.id, sku: e.sku, kind: "reprice", planned: e.priceSeen, found: l.price, ack: `reprice:${e.sku}` });
    else pending.push(e);
  }
  if (conflicts.length) return done({ ok: false, refused: "conflict: cart changed since the plan; nothing applied", conflicts, alreadyApplied });
  if (!pending.length && current) return done({ ok: true, applied: [], alreadyApplied, verification: verifyPlan(plan, current, { ack }) });

  const applied = [];
  let failed = null;
  for (const e of pending) {
    crossings.editCalls++;
    const r = await adapter.apply(e);
    if (!r?.ok) { failed = { id: e.id, error: r?.error ?? "rejected" }; break; }
    applied.push(e.id);
  }
  crossings.readBacks++;
  const final = await adapter.readBack();
  const verification = verifyPlan(plan, final, { ack });
  return done({ ok: !failed && verification.ok, applied, alreadyApplied, failed, verification, final });
}

// ---- fixture adapter (local rehearsal only) -------------------------------------

export function fixtureCart(sample, { faults = {} } = {}) {
  const state = structuredClone(sample);
  return {
    kind: "fixture",
    state,
    async readBack() {
      const rb = structuredClone(state);
      for (const [sku, price] of Object.entries(faults.repriceOnRead || {})) {
        const l = rb.lines.find((x) => x.sku === sku);
        if (l) l.price = price;
      }
      rb.capturedAt = new Date().toISOString();
      return rb;
    },
    async apply(e) {
      const i = state.lines.findIndex((l) => l.sku === e.sku);
      if (e.op === "remove") { if (i >= 0) state.lines.splice(i, 1); }
      else {
        const cap = faults.capAmount?.[e.sku];
        const to = cap != null ? Math.min(cap, e.to) : e.to;
        const qty = e.unit === "g" ? to / 1000 : to;
        if (i >= 0) state.lines[i].qty = qty;
        else if (e.add) state.lines.push({ sku: e.sku, title: e.add.title, unit: e.add.unit, qty, price: e.add.price, stock: "in_stock" });
        else return { ok: false, error: "unknown sku" };
      }
      faults.afterEdit?.(state, e);
      if (faults.loseSlot) state.slots.forEach((s) => s.id === state.selectedSlotId && (s.available = false));
      return { ok: true };
    },
  };
}

async function loadFixtures() {
  const read = async (f) => JSON.parse(await readFile(join(FIXTURES, f), "utf8"));
  return { readBack: await read("cart-readback.sample.json"), request: await read("cart-request.sample.json"), catalog: await read("cart-catalog.sample.json") };
}
const stamp = (rb) => ({ ...structuredClone(rb), capturedAt: new Date().toISOString() });

// One full happy-path cycle: plan → apply → one final read-back → verify.
async function happyCycle(fx) {
  const t0 = performance.now();
  const p = planEdits({ readBack: stamp(fx.readBack), request: fx.request, catalog: fx.catalog, mode: "fixture-rehearsal" });
  const r = await applyPlan(p.plan, fixtureCart(fx.readBack), { dryRun: false });
  return { ms: performance.now() - t0, plan: p.plan, result: r };
}

const pct = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)].toFixed(3);
};

export async function rehearse({ n = 30, cold = 10 } = {}) {
  const fx = await loadFixtures();
  const scenarios = [];
  const check = (name, pass, detail) => scenarios.push({ name, pass: Boolean(pass), ...detail });
  const plan = (rb = stamp(fx.readBack), request = fx.request) => planEdits({ readBack: rb, request, catalog: fx.catalog, mode: "fixture-rehearsal" });

  const h = await happyCycle(fx);
  const v = h.result.verification;
  check("happy: all intended changes, no collateral, slot kept", h.result.ok && v.landed.length === h.plan.edits.length && !v.collateral.length, {
    edits: h.plan.edits.map((e) => `${e.seq}.${e.op} ${e.sku} ${e.from}->${e.to}${e.unit}`),
    noops: h.plan.noops.length,
    crossings: h.result.crossings,
  });
  const p2 = plan();
  check("stable ids: same inputs → same planId and edit ids", p2.plan.planId === h.plan.planId && p2.plan.edits.every((e, i) => e.id === h.plan.edits[i].id), { planId: h.plan.planId });
  check("immutable plan", Object.isFrozen(p2.plan) && Object.isFrozen(p2.plan.edits[0]), {});
  const replay = await applyPlan(h.plan, fixtureCart(h.result.final), { dryRun: false, current: h.result.final });
  check("idempotent replay: alreadyApplied, zero edit calls", replay.ok && replay.alreadyApplied.length === h.plan.edits.length && replay.crossings.browser === 0, { crossings: replay.crossings });
  const dry = await applyPlan(p2.plan, fixtureCart(fx.readBack));
  check("dry-run default: no adapter call", dry.dryRun && dry.crossings.browser === 0, {});

  const changed = stamp(fx.readBack);
  changed.lines.find((l) => l.sku === "37815").qty = 3;
  const conflict = await applyPlan(p2.plan, fixtureCart(changed), { dryRun: false, current: changed });
  check("conflict: cart changed since plan → refused, nothing applied", !conflict.ok && conflict.conflicts?.length && conflict.crossings.editCalls === 0, { conflicts: conflict.conflicts });

  const repriced = stamp(fx.readBack);
  repriced.lines.find((l) => l.sku === "37815").price = 99.9;
  const rp = await applyPlan(p2.plan, fixtureCart(repriced), { dryRun: false, current: repriced });
  const rpAck = await applyPlan(p2.plan, fixtureCart(repriced, { faults: { repriceOnRead: { "37815": 99.9 } } }), { dryRun: false, current: repriced, ack: ["reprice:37815"] });
  check("reprice: refused without ack, verified with ack", !rp.ok && rp.conflicts?.[0]?.kind === "reprice" && rpAck.ok, {});

  const dup = stamp(fx.readBack);
  dup.lines.push({ ...dup.lines[0] });
  check("ambiguous: duplicate SKU line → plan fails closed", !plan(dup).ok, { errors: plan(dup).errors });
  const badUnit = { edits: [{ op: "set", sku: "958475", quantity: 2, unit: "pcs" }] };
  check("unit mismatch: pcs for a weighed SKU → fails closed", !plan(undefined, badUnit).ok, { errors: plan(undefined, badUnit).errors });
  const byTitle = { edits: [{ op: "set", title: "Кефір", quantity: 2, unit: "pcs" }] };
  check("title-only edit → fails closed", !plan(undefined, byTitle).ok, {});
  check("reorder field → refused", !plan(undefined, { ...fx.request, fromOrder: "x" }).ok, {});
  const stale = { ...stamp(fx.readBack), capturedAt: new Date(Date.now() - 10 * 60_000).toISOString() };
  check("stale read-back → plan refused", !plan(stale).ok, {});

  const capped = await applyPlan(p2.plan, fixtureCart(fx.readBack, { faults: { capAmount: { "485571": 1 } } }), { dryRun: false });
  check("store cap: final read-back shows shortfall → not ok", !capped.ok && capped.verification.mismatched.length === 1, { mismatched: capped.verification.mismatched });
  const coll = await applyPlan(p2.plan, fixtureCart(fx.readBack, { faults: { afterEdit: (s, e) => e.seq === 1 && s.lines.push({ sku: "999", title: "x", unit: "pcs", qty: 1, price: 1 }) } }), { dryRun: false });
  check("collateral: unrequested line appears → not ok", !coll.ok && coll.verification.collateral.length === 1, {});
  const lost = await applyPlan(p2.plan, fixtureCart(fx.readBack, { faults: { loseSlot: true } }), { dryRun: false });
  check("slot lost after edits → not ok", !lost.ok && !lost.verification.slot.ok, {});

  // Warm: in-process cycles. Cold: a fresh node process per cycle (module load included).
  const warm = [];
  for (let i = 0; i < n; i++) warm.push((await happyCycle(fx)).ms);
  const coldMs = [];
  for (let i = 0; i < cold; i++) {
    const t = performance.now();
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "rehearse", "--once"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`cold run failed: ${r.stderr}`);
    coldMs.push(performance.now() - t);
  }
  const E = h.plan.edits.length;
  return {
    mode: "fixture-rehearsal",
    verifiedLocally: true,
    liveVerified: false,
    note: "fixture timings measure this tool only; they are not live savings",
    pass: scenarios.filter((s) => s.pass).length,
    total: scenarios.length,
    scenarios,
    timings: {
      warm: { n, p50: pct(warm, 0.5), p95: pct(warm, 0.95), unit: "ms" },
      cold: { n: cold, p50: pct(coldMs, 0.5), p95: pct(coldMs, 0.95), unit: "ms (process spawn incl.)" },
    },
    boundary: {
      fixtureMeasured: h.result.crossings,
      assistedLivePerBatch: { modelToolCalls: 2, browserCrossings: `1 read-back + ${E} edits + 1 final read-back = ${E + 2}`, note: "structure from the plan, not measured on a live store" },
    },
  };
}

// ---- CLI ----------------------------------------------------------------------

async function main(argv) {
  const [cmd = "--help", ...rest] = argv;
  const opt = { ack: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const val = () => {
      if (i + 1 >= rest.length) throw new Error(`${a} needs a value`);
      return rest[++i];
    };
    if (a === "--readback") opt.readback = val();
    else if (a === "--request") opt.request = val();
    else if (a === "--catalog") opt.catalog = val();
    else if (a === "--plan") opt.plan = val();
    else if (a === "--ack") opt.ack.push(val());
    else if (a === "--max-age-sec") opt.maxAgeMs = Number(val()) * 1000;
    else if (a === "--fixture") opt.fixture = true;
    else if (a === "--n") opt.n = Number(val());
    else if (a === "--cold") opt.cold = Number(val());
    else if (a === "--once") opt.once = true;
    else throw new Error(`unknown argument ${a} (see --help)`);
  }
  const readJson = async (f) => JSON.parse(await readFile(f, "utf8"));
  const print = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return void process.stdout.write(HELP);
  if (cmd === "plan") {
    if (!opt.readback || !opt.request) throw new Error("plan needs --readback and --request");
    let readBack = await readJson(opt.readback);
    if (opt.fixture) readBack = stamp(readBack);
    const r = planEdits({ readBack, request: await readJson(opt.request), catalog: opt.catalog ? await readJson(opt.catalog) : null, maxAgeMs: opt.maxAgeMs ?? DEFAULT_MAX_AGE_MS, mode: opt.fixture ? "fixture-rehearsal" : "assisted-live" });
    print(r);
    if (!r.ok) process.exitCode = 3;
    return;
  }
  if (cmd === "verify") {
    if (!opt.plan || !opt.readback) throw new Error("verify needs --plan and --readback");
    const p = await readJson(opt.plan);
    const r = verifyPlan(p.plan ?? p, await readJson(opt.readback), { ack: opt.ack });
    print(r);
    if (!r.ok) process.exitCode = 3;
    return;
  }
  if (cmd === "rehearse") {
    if (opt.once) {
      const h = await happyCycle(await loadFixtures());
      if (!h.result.ok) process.exitCode = 1;
      return;
    }
    const r = await rehearse({ n: opt.n || 30, cold: opt.cold ?? 10 });
    print(r);
    if (r.pass !== r.total) process.exitCode = 1;
    return;
  }
  throw new Error(`unknown command ${cmd} (see --help)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`cart-plan: ${e.message}`);
    process.exit(2);
  });
}

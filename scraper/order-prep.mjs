// Order preparation lookup: for each need in a request (Ukrainian search terms +
// constraints), search the public zakaz.ua store and return a compact, stable
// candidate list — SKU, title, unit, pack, price, nutrition per 100 g, gallery.
// Read-only: no account, no cart, no store writes. Searches only the terms asked
// for (bounded pages), never walks the catalog. Run with --help for usage.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RAW_DIR, fetchJson, pool, readJsonIfExists } from "./lib.mjs";
import { AUCHAN_STORE_ID, ZAKAZ_HEADERS, ZAKAZ_MAX_PER_PAGE, nutrition, pickImage, prices, zakazBase } from "./zakaz.mjs";

const HELP = `order-prep — prepare grocery order candidates from the public zakaz.ua store (read-only)

Usage:
  node scraper/order-prep.mjs --request <file.json> [options]
  node scraper/order-prep.mjs --q <term> [--q <term>...] [--kcal MIN-MAX[@TARGET]] [options]

Request file: {"store":"${AUCHAN_STORE_ID}","needs":[{"id":"grain","terms":["гречка"],
  "kcal":{"min":300,"max":360,"target":330},"limit":5,"requireCart":true}]}
  Each need is searched independently; needs run in parallel (bounded).

Options:
  --source live|snapshot|auto  live = search API now; snapshot = scraper/raw/auchan.json
                               (stale, no SKU/gallery/cart flag); auto (default) = live,
                               falling back to the snapshot per need on error
  --dry-run                    print the planned requests, make none
  --text                       compact text rendering instead of JSON
  --concurrency N              parallel needs (default 3, max 4)
  --per-page N                 results per search page (default 30, max ${ZAKAZ_MAX_PER_PAGE})
  --max-pages N                pages per term (default 1)
  --limit N                    candidates per need (default 5)

Output (JSON): {source, asOf, ms, requests, needs:[{id, source, stale, asOf, candidates,
  unknownKcal, excluded, fuzzyTerms, error}]}. null fields = the store did not say (unknown),
  never zero. "stale": true marks snapshot data; check live before a real order.

Authenticated handoff (this tool never logs in, edits a cart or orders; a human-authorized
operator session does, after this lookup):
  1. Use only the profile the owner authorized. Reuse an already logged-in site session or
     the native credential manager; if a sign-in email is needed, use the narrowly scoped
     address given at authorization. Never display, log or trace a credential or OTP, never
     store one in plaintext; stop and hand over for any human-owned factor (OTP, SMS, captcha).
  2. Check address-specific delivery slots first, and again at confirmation.
  3. Reuse one session; apply all cart edits as one batch, then read the cart back once
     and compare it with this tool's candidates (price, pack, stock) — scraper/cart-plan.mjs
     plans that batch from this output (--catalog) and verifies the final read-back.
  4. Order history: only when asked, compare all accessible orders by item frequency and
     typical quantity; never silently treat the last order as the history.
`;

const clampInt = (v, def, lo, hi) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};

// ---- provider: zakaz.ua -------------------------------------------------

function gallery(p) {
  const list = Array.isArray(p.gallery) && p.gallery.length ? p.gallery : p.img ? [p.img] : [];
  return list
    .map((g) => g?.s350x350 || pickImage(g))
    .filter(Boolean)
    .slice(0, 4);
}

// Price per 100 g/ml when the pack size is known; kg-priced goods are per kg.
function per100(price, unit, weightG, volumeMl) {
  if (price == null) return null;
  if (unit === "kg") return Math.round(price * 10) / 100;
  const size = weightG || volumeMl;
  return size ? Math.round((price / size) * 10000) / 100 : null;
}

// One live API product → the compact candidate shape.
export function compactZakaz(p) {
  const { price, oldPrice } = prices(p);
  const weightG = typeof p.weight === "number" && p.weight > 0 ? p.weight : null;
  const volumeMl = typeof p.volume === "number" && p.volume > 0 ? p.volume : null;
  return {
    sku: p.sku ?? null,
    ean: p.ean ?? null,
    title: p.title,
    unit: p.unit ?? null,
    pack: {
      weightG,
      volumeMl,
      bundle: p.bundle ?? null,
      min: p.quantity?.min ?? null,
      step: p.quantity?.step ?? null,
    },
    price,
    oldPrice,
    pricePer100: per100(price, p.unit, weightG, volumeMl),
    ...nutrition(p),
    stock: p.verbose_stock ?? (p.in_stock === true ? "in_stock" : p.in_stock === false ? "out_of_stock" : null),
    inStock: typeof p.in_stock === "boolean" ? p.in_stock : null,
    cart: typeof p.available_for_cart === "boolean" ? p.available_for_cart : null,
    url: p.web_url ?? null,
    gallery: gallery(p),
  };
}

// The live search a provider exposes: term → {items (compact), fuzzy, total}.
export function zakazSearch({ storeId = AUCHAN_STORE_ID, perPage = 30, maxPages = 1 } = {}) {
  const base = zakazBase(storeId);
  const urls = (term, onlyAvailable) =>
    Array.from({ length: maxPages }, (_, i) => {
      const qs = new URLSearchParams({ q: term, page: String(i + 1), per_page: String(perPage) });
      if (onlyAvailable) qs.set("available", "1");
      return `${base}/products/search/?${qs}`;
    });
  return {
    name: "zakaz",
    live: true,
    urls,
    async search(term, { onlyAvailable }) {
      const items = [];
      let fuzzy = false;
      let total = null;
      for (const url of urls(term, onlyAvailable)) {
        const data = await fetchJson(url, { headers: ZAKAZ_HEADERS, tries: 2, throttleTries: 2, timeoutMs: 15000 });
        const results = data?.results || [];
        fuzzy ||= data?.is_fuzzy === true;
        total ??= data?.count ?? null;
        items.push(...results.map(compactZakaz));
        if (results.length < perPage) break;
      }
      return { items, fuzzy, total };
    },
  };
}

// ---- provider: stale local snapshot (offline fallback) ------------------

const fold = (s) => String(s).toLowerCase().replace(/ё/g, "е").replace(/[ʼ’`']/g, "'");
// A loose stem match so "гречка" also finds "гречана"/"гречкою".
const termMatcher = (term) => {
  const stems = fold(term)
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length > 5 ? w.slice(0, w.length - 2) : w));
  return (title) => {
    const t = fold(title);
    return stems.every((s) => t.includes(s));
  };
};

export async function snapshotSearch({ path = join(RAW_DIR, "auchan.json"), perPage = 30, maxPages = 1 } = {}) {
  const snap = await readJsonIfExists(path);
  const cap = perPage * maxPages;
  return {
    name: "snapshot",
    live: false,
    asOf: snap?.generatedAt ?? null,
    available: Boolean(snap?.products?.length),
    async search(term) {
      if (!snap?.products) throw new Error(`no snapshot at ${path}`);
      const match = termMatcher(term);
      const items = snap.products
        .filter((p) => match(p.title))
        .slice(0, cap)
        .map((p) => ({
          sku: null, // not in the snapshot
          ean: typeof p.id === "string" ? p.id : null,
          title: p.title,
          unit: p.unit ?? null,
          pack: { weightG: p.weight ?? null, volumeMl: p.volume ?? null, bundle: null, min: null, step: null },
          price: p.price ?? null,
          oldPrice: p.oldPrice ?? null,
          pricePer100: per100(p.price ?? null, p.unit, p.weight, p.volume),
          kcal: p.kcal ?? null,
          protein: p.protein ?? null,
          fat: p.fat ?? null,
          carbs: p.carbs ?? null,
          stock: null,
          inStock: typeof p.inStock === "boolean" ? p.inStock : null, // as of snapshot time
          cart: null,
          url: p.url ?? null,
          gallery: p.img ? [p.img] : [],
        }));
      return { items, fuzzy: false, total: items.length };
    },
  };
}

// ---- selection (provider-independent) -----------------------------------

function selectCandidates(items, need) {
  const { kcal = {}, limit = 5, requireCart = true } = need;
  const excluded = { outOfStock: 0, notCartable: 0, kcalOutOfRange: 0 };
  const seen = new Set();
  const ok = [];
  const unknownKcal = [];
  for (const it of items) {
    const key = it.ean || it.sku || it.title;
    if (seen.has(key)) continue;
    seen.add(key);
    if (requireCart && it.inStock === false) { excluded.outOfStock++; continue; }
    if (requireCart && it.cart === false) { excluded.notCartable++; continue; }
    if (it.kcal == null) {
      if (kcal.min != null || kcal.max != null || kcal.target != null) { unknownKcal.push(it); continue; }
    } else if ((kcal.min != null && it.kcal < kcal.min) || (kcal.max != null && it.kcal > kcal.max)) {
      excluded.kcalOutOfRange++;
      continue;
    }
    ok.push(it);
  }
  if (kcal.target != null) {
    // Stable: ties keep search relevance order.
    ok.sort((a, b) => Math.abs(a.kcal - kcal.target) - Math.abs(b.kcal - kcal.target));
  }
  return { candidates: ok.slice(0, limit), unknownKcal: unknownKcal.slice(0, limit), excluded, matched: seen.size };
}

/**
 * Prepare candidates for every need. `providers.primary` is searched first;
 * `providers.fallback` (if any) is used per need when the primary throws.
 * Returns structured data only; rendering is separate (renderText).
 */
export async function prepareOrder(request, { providers, concurrency = 3 }) {
  const t0 = performance.now();
  const needs = (request.needs || []).map((n, i) => ({ id: n.id ?? `need-${i + 1}`, ...n }));
  const out = new Array(needs.length);
  const run = async (need, provider) => {
    const items = [];
    const fuzzyTerms = [];
    for (const term of need.terms || []) {
      const r = await provider.search(term, { onlyAvailable: need.requireCart !== false });
      items.push(...r.items);
      if (r.fuzzy) fuzzyTerms.push(term);
    }
    return {
      source: provider.live ? "live" : "snapshot",
      stale: !provider.live,
      asOf: provider.live ? new Date().toISOString() : provider.asOf ?? null,
      fuzzyTerms,
      ...selectCandidates(items, need),
    };
  };
  await pool(needs.map((n, i) => [n, i]), Math.min(4, Math.max(1, concurrency)), async ([need, i]) => {
    const t = performance.now();
    let res;
    try {
      res = await run(need, providers.primary);
    } catch (e) {
      const err = e.message;
      if (providers.fallback) {
        try {
          res = { ...(await run(need, providers.fallback)), error: `live failed, snapshot used: ${err}` };
        } catch (e2) {
          res = { error: `${err}; fallback: ${e2.message}` };
        }
      } else res = { error: err };
    }
    out[i] = { id: need.id, terms: need.terms, kcal: need.kcal ?? null, ms: Math.round(performance.now() - t), ...res };
  });
  return { ms: Math.round(performance.now() - t0), needs: out };
}

export function renderText(result) {
  const f = (v, suf = "") => (v == null ? "?" : `${v}${suf}`);
  const lines = [`${result.needs.length} needs, ${result.ms} ms, ${result.requests ?? "?"} HTTP requests`];
  for (const n of result.needs) {
    const k = n.kcal ? ` kcal ${f(n.kcal.min)}-${f(n.kcal.max)}${n.kcal.target != null ? `@${n.kcal.target}` : ""}` : "";
    lines.push(`\n[${n.id}] ${(n.terms || []).join(" | ")}${k} — ${n.source ?? "none"}${n.stale ? ` (STALE, as of ${n.asOf})` : ""}, ${n.ms} ms`);
    if (n.error) lines.push(`  ! ${n.error}`);
    if (n.fuzzyTerms?.length) lines.push(`  ~ fuzzy match for: ${n.fuzzyTerms.join(", ")}`);
    for (const c of n.candidates || []) {
      const pack = c.pack.weightG ? `${c.pack.weightG}g` : c.pack.volumeMl ? `${c.pack.volumeMl}ml` : c.unit;
      lines.push(`  ${f(c.sku)}  ${c.title}  [${f(pack)}]  ${f(c.price, "₴")}  ${f(c.kcal)} kcal  P${f(c.protein)} F${f(c.fat)} C${f(c.carbs)}  ${f(c.stock)}`);
    }
    if (n.unknownKcal?.length) lines.push(`  (+${n.unknownKcal.length} with unknown kcal)`);
    if (n.excluded) lines.push(`  excluded: ${Object.entries(n.excluded).map(([a, b]) => `${a}=${b}`).join(" ")}`);
  }
  return lines.join("\n");
}

// ---- CLI ------------------------------------------------------------------

function parseKcal(s) {
  const m = String(s).match(/^(\d+(?:\.\d+)?)?-(\d+(?:\.\d+)?)?(?:@(\d+(?:\.\d+)?))?$/);
  if (!m) throw new Error(`--kcal expects MIN-MAX[@TARGET], got ${s}`);
  const n = (x) => (x == null ? undefined : Number(x));
  return { min: n(m[1]), max: n(m[2]), target: n(m[3]) };
}

async function main(argv) {
  const opt = { q: [], source: "auto", concurrency: 3, perPage: 30, maxPages: 1, limit: 5 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--help" || a === "-h") return void process.stdout.write(HELP);
    else if (a === "--request") opt.request = val();
    else if (a === "--q") opt.q.push(val());
    else if (a === "--kcal") opt.kcal = parseKcal(val());
    else if (a === "--source") opt.source = val();
    else if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--text") opt.text = true;
    else if (a === "--concurrency") opt.concurrency = clampInt(val(), 3, 1, 4);
    else if (a === "--per-page") opt.perPage = clampInt(val(), 30, 1, ZAKAZ_MAX_PER_PAGE);
    else if (a === "--max-pages") opt.maxPages = clampInt(val(), 1, 1, 5);
    else if (a === "--limit") opt.limit = clampInt(val(), 5, 1, 50);
    else throw new Error(`unknown argument ${a} (see --help)`);
  }
  if (!["live", "snapshot", "auto"].includes(opt.source)) throw new Error(`--source must be live|snapshot|auto`);

  const request = opt.request
    ? JSON.parse(await readFile(opt.request, "utf8"))
    : { needs: opt.q.map((q, i) => ({ id: `q${i + 1}`, terms: [q], kcal: opt.kcal, limit: opt.limit })) };
  if (!request.needs?.length) throw new Error("no needs: pass --request <file> or --q <term> (see --help)");
  for (const n of request.needs) n.limit ??= opt.limit;

  const live = zakazSearch({ storeId: request.store || AUCHAN_STORE_ID, perPage: opt.perPage, maxPages: opt.maxPages });
  if (opt.dryRun) {
    const plan = request.needs.map((n) => ({
      id: n.id,
      requests: opt.source === "snapshot" ? [] : (n.terms || []).flatMap((t) => live.urls(t, n.requireCart !== false)),
    }));
    const max = plan.reduce((s, p) => s + p.requests.length, 0);
    process.stdout.write(JSON.stringify({ dryRun: true, source: opt.source, maxRequests: max, plan }, null, 2) + "\n");
    return;
  }

  // Count real HTTP attempts (retries included) for the timing evidence.
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => (requests++, realFetch(...args));

  const snap = opt.source === "live" ? null : await snapshotSearch({ perPage: opt.perPage, maxPages: opt.maxPages });
  const providers =
    opt.source === "snapshot" ? { primary: snap } : { primary: live, fallback: snap?.available ? snap : null };
  const result = await prepareOrder(request, { providers, concurrency: opt.concurrency });
  result.requests = requests;
  process.stdout.write((opt.text ? renderText(result) : JSON.stringify(result, null, 2)) + "\n");
  if (result.needs.some((n) => n.error && !n.source)) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`order-prep: ${e.message}`);
    process.exit(2);
  });
}

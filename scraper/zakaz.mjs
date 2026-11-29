// zakaz.ua (stores-api) specifics shared by the full-catalog scraper and the
// order-preparation lookup: store id, request headers, and the normalization of
// one API product into numeric nutrition/price fields.

import { num } from "./lib.mjs";

export const AUCHAN_STORE_ID = "48246409"; // Auchan Lviv DRIVE
export const zakazBase = (storeId = AUCHAN_STORE_ID) => `https://stores-api.zakaz.ua/stores/${storeId}`;
export const ZAKAZ_HEADERS = {
  "Accept-Language": "uk",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
};
export const ZAKAZ_MAX_PER_PAGE = 100; // API rejects per_page > 100 with HTTP 400

// Energy may rarely come as kJ — normalize to kcal.
export function energyKcal(s) {
  const n = num(s);
  if (n == null) return null;
  if (/kj|кдж/i.test(String(s)) && !/kcal|ккал/i.test(String(s))) return Math.round((n / 4.184) * 10) / 10;
  return n;
}

export function pickImage(img) {
  if (!img || typeof img !== "object") return null;
  return (
    img.s200x200 ||
    img.s350x350 ||
    img.s464x464 ||
    img.main ||
    img.normal ||
    Object.values(img).find((v) => typeof v === "string" && v.startsWith("http")) ||
    null
  );
}

// Per-100 g/ml nutrition as numbers (null = the store did not say).
export function nutrition(p) {
  const nf = p.nutrition_facts || {};
  return {
    kcal: energyKcal(nf.ingredient_energy),
    protein: num(nf.ingredient_protein),
    fat: num(nf.ingredient_fat),
    carbs: num(nf.ingredient_carbohydrates),
  };
}

// Price fields in UAH (the API sends kopecks).
export function prices(p) {
  const price = typeof p.price === "number" ? p.price / 100 : null;
  const discounted =
    p.discount?.status === true &&
    typeof p.discount.old_price === "number" &&
    typeof p.price === "number" &&
    p.discount.old_price > p.price;
  return { price, oldPrice: discounted ? p.discount.old_price / 100 : null };
}

// Shared helpers for the Gadget import scripts.
import { readFileSync } from "node:fs";

/** RFC 4180 CSV -> array of objects (handles quotes, escaped quotes, newlines in fields). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const [header, ...data] = rows;
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] === "" ? null : r[i]])));
}

/** Read a Gadget data export (.csv or .json array). */
export function readExport(file) {
  const text = readFileSync(file, "utf8");
  const rows = file.endsWith(".csv") ? parseCsv(text) : JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error(`${file}: expected an array of records`);
  return rows;
}

/** Gadget CSV exports carry JSON as strings. */
export function maybeJson(v) {
  if (typeof v !== "string") return v ?? null;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try { return JSON.parse(t); } catch { return v; }
}

export const ts = (v) => (v == null || v === "" ? null : new Date(Number.isNaN(Number(v)) ? v : Number(v)));

export function requireDb() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required (use the TARGET environment's Neon URL)");
    process.exit(1);
  }
  const host = new URL(process.env.DATABASE_URL).host;
  console.log(`target db: ${host}`);
  return process.env.DATABASE_URL;
}

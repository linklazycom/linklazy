#!/usr/bin/env node
/**
 * Generate lib/db/schema.ts (Drizzle) from a pg_dump --schema-only file.
 *
 * Usage:
 *   node scripts/gen-drizzle-schema.mjs <schema-dump.sql> [output.ts]
 *
 * Parses public-schema enums, CREATE TABLE column definitions, and
 * ALTER TABLE ... ADD CONSTRAINT PRIMARY KEY / FOREIGN KEY statements.
 * Check constraints, indexes, RLS policies, triggers and functions are
 * intentionally NOT generated here — the SQL dump remains the source of
 * truth for those during migration (see docs/migration-runbook.md).
 */
import { readFileSync, writeFileSync } from "node:fs";

const [, , dumpPath, outPath = "lib/db/schema.ts"] = process.argv;
if (!dumpPath) {
  console.error("Usage: node scripts/gen-drizzle-schema.mjs <schema-dump.sql> [output.ts]");
  process.exit(1);
}
const sql = readFileSync(dumpPath, "utf8");

const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const pascal = (s) => camel(s).replace(/^./, (c) => c.toUpperCase());

// ---- enums (public only) ----
const enums = new Map();
for (const m of sql.matchAll(/CREATE TYPE public\.(\w+) AS ENUM \(([\s\S]*?)\);/g)) {
  const values = [...m[2].matchAll(/'((?:[^']|'')*)'/g)].map((v) => v[1].replace(/''/g, "'"));
  enums.set(m[1], values);
}

// ---- split a CREATE TABLE body on top-level commas ----
function splitTopLevel(body) {
  const parts = [];
  let depth = 0, inStr = false, cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") { cur += body[++i]; } else inStr = false;
      }
      continue;
    }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ---- tables ----
const tables = new Map(); // name -> [{col, type, rest}]
for (const m of sql.matchAll(/CREATE TABLE public\.(\w+) \(([\s\S]*?)\n\);/g)) {
  const cols = [];
  for (const part of splitTopLevel(m[2])) {
    if (/^(CONSTRAINT|PRIMARY KEY|FOREIGN KEY|UNIQUE|CHECK)\b/i.test(part)) continue;
    const cm = part.match(/^"?(\w+)"?\s+([\s\S]+)$/);
    if (!cm) continue;
    cols.push({ col: cm[1], def: cm[2].trim() });
  }
  tables.set(m[1], cols);
}

// ---- PK / FK from ALTER TABLE ----
const pks = new Map(); // table -> [cols]
const fks = new Map(); // table -> [{col, refTable, refCol, onDelete}]
for (const m of sql.matchAll(/ALTER TABLE ONLY public\.(\w+)\s+ADD CONSTRAINT \w+ PRIMARY KEY \(([^)]+)\);/g)) {
  pks.set(m[1], m[2].split(",").map((c) => c.trim().replace(/"/g, "")));
}
for (const m of sql.matchAll(
  /ALTER TABLE ONLY public\.(\w+)\s+ADD CONSTRAINT \w+ FOREIGN KEY \((\w+)\) REFERENCES (?:public|auth)\.(\w+)\((\w+)\)(?: ON DELETE (CASCADE|SET NULL|SET DEFAULT|RESTRICT|NO ACTION))?/g
)) {
  const [, table, col, refTable, refCol, onDelete] = m;
  if (!fks.has(table)) fks.set(table, []);
  fks.get(table).push({ col, refTable, refCol, onDelete, authRef: m[0].includes("REFERENCES auth.") });
}

// identity / sequence-default columns
const identityCols = new Set();
for (const m of sql.matchAll(/ALTER TABLE (?:ONLY )?public\.(\w+) ALTER COLUMN (\w+) ADD GENERATED ALWAYS AS IDENTITY/g))
  identityCols.add(`${m[1]}.${m[2]}`);
for (const m of sql.matchAll(/ALTER TABLE ONLY public\.(\w+) ALTER COLUMN (\w+) SET DEFAULT nextval\(/g))
  identityCols.add(`${m[1]}.${m[2]}`);

// ---- type mapping ----
const gaps = [];
function mapType(table, col, def) {
  // returns { expr, rest } where expr is the drizzle column builder call
  const name = JSON.stringify(col);
  let rest = def;
  const take = (re) => {
    const m = rest.match(re);
    if (m) rest = rest.slice(m[0].length).trim();
    return m;
  };
  let expr;
  let m;
  if ((m = take(/^public\.(\w+)(\[\])?/))) {
    if (!enums.has(m[1])) { gaps.push(`${table}.${col}: unknown enum ${m[1]}`); expr = `text(${name})`; }
    else expr = `${camel(m[1])}Enum(${name})`;
    if (m[2]) expr += `.array()`;
  } else if (take(/^uuid(\[\])?/)) expr = `uuid(${name})`;
  else if (take(/^text(\[\])?/)) expr = `text(${name})`;
  else if (take(/^(character varying|varchar)(\(\d+\))?(\[\])?/)) expr = `varchar(${name})`;
  else if (take(/^(character|char)(\(\d+\))?/)) expr = `char(${name})`;
  else if (take(/^(integer|int4?)(\[\])?/)) expr = `integer(${name})`;
  else if (take(/^(bigint|int8)/)) expr = `bigint(${name}, { mode: "number" })`;
  else if (take(/^(smallint|int2)/)) expr = `smallint(${name})`;
  else if (take(/^boolean/)) expr = `boolean(${name})`;
  else if (take(/^timestamp with time zone/)) expr = `timestamp(${name}, { withTimezone: true })`;
  else if (take(/^timestamp without time zone/)) expr = `timestamp(${name})`;
  else if (take(/^date\b/)) expr = `date(${name})`;
  else if (take(/^time with time zone/)) expr = `time(${name}, { withTimezone: true })`;
  else if (take(/^time without time zone/)) expr = `time(${name})`;
  else if ((m = take(/^numeric(?:\((\d+),(\d+)\))?/))) {
    expr = m[1] ? `numeric(${name}, { precision: ${m[1]}, scale: ${m[2]} })` : `numeric(${name})`;
  }
  else if (take(/^(double precision|real)/)) expr = `doublePrecision(${name})`;
  else if (take(/^jsonb/)) expr = `jsonb(${name})`;
  else if (take(/^json\b/)) expr = `json(${name})`;
  else if (take(/^bytea/)) expr = `bytea(${name})`;
  else if (take(/^inet/)) expr = `inet(${name})`;
  else if (take(/^interval/)) expr = `interval(${name})`;
  else if (take(/^tsvector/)) { gaps.push(`${table}.${col}: tsvector mapped to text`); expr = `text(${name})`; }
  else if (take(/^extensions\.vector(?:\(\d+\))?/) || take(/^vector(?:\(\d+\))?/)) {
    gaps.push(`${table}.${col}: vector mapped to text`);
    expr = `text(${name})`;
  } else {
    gaps.push(`${table}.${col}: unmapped type "${def.split(/\s+/).slice(0, 3).join(" ")}" -> text`);
    expr = `text(${name})`;
    rest = rest.replace(/^\S+/, "").trim();
  }
  if (/\[\]/.test(def.split(/\s/)[0]) && !expr.includes(".array()")) expr += ".array()";
  return { expr, rest };
}

function columnExpr(table, { col, def }) {
  const generated = def.match(/GENERATED ALWAYS AS \(([\s\S]+)\) STORED/);
  const { expr, rest } = mapType(table, col, def);
  let out = expr;
  const pkCols = pks.get(table) ?? [];
  if (pkCols.length === 1 && pkCols[0] === col) out += ".primaryKey()";
  const fk = (fks.get(table) ?? []).find((f) => f.col === col);
  if (fk && tables.has(fk.refTable)) {
    const onDelete = fk.onDelete ? `, { onDelete: "${fk.onDelete.toLowerCase()}" }` : "";
    const selfRef = fk.refTable === table ? ": AnyPgColumn" : "";
    out += `.references(()${selfRef} => ${camel(fk.refTable)}.${camel(fk.refCol)}${onDelete})`;
  } else if (fk?.authRef) {
    gaps.push(`${table}.${col}: FK to auth.${fk.refTable} omitted (auth schema replaced by better-auth)`);
  }
  if (/NOT NULL/.test(rest)) out += ".notNull()";
  if (identityCols.has(`${table}.${col}`)) out += ".generatedAlwaysAsIdentity()";
  if (generated) {
    gaps.push(`${table}.${col}: generated column, expression kept as SQL`);
    out += `.generatedAlwaysAs(sql\`${generated[1].replace(/`/g, "\\`")}\`)`;
  } else {
    const dm = rest.match(/DEFAULT ([\s\S]+?)(?: NOT NULL)?$/);
    if (dm) {
      let d = dm[1].trim();
      const strLit = d.match(/^'((?:[^']|'')*)'(?:::[\w.]+)?$/);
      if (strLit && (strLit[1] === "{}" || strLit[1] === "[]")) out += `.default(sql\`'${strLit[1]}'::jsonb\`)`;
      else if (strLit) out += `.default(${JSON.stringify(strLit[1].replace(/''/g, "'"))})`;
      else if (/^-?\d+(\.\d+)?$/.test(d)) out += expr.startsWith("numeric(") ? `.default("${d}")` : `.default(${d})`;
      else if (d === "true" || d === "false") out += `.default(${d})`;
      else if (/^now\(\)$/.test(d) || /^CURRENT_TIMESTAMP$/i.test(d)) out += `.defaultNow()`;
      else if (/uuid_generate_v4\(\)|gen_random_uuid\(\)/.test(d)) out += `.defaultRandom()`;
      else if (/^'\{\}'::/.test(d) || /^'\[\]'::/.test(d)) out += `.default(sql\`${d}\`)`;
      else out += `.default(sql\`${d.replace(/`/g, "\\`")}\`)`;
    }
  }
  return out;
}

// ---- emit ----
const usedBuilders = new Set(["pgTable", "pgEnum", "type AnyPgColumn"]);
const tableBlocks = [];
for (const [table, cols] of tables) {
  const lines = cols.map((c) => {
    const expr = columnExpr(table, c);
    for (const b of expr.matchAll(/^(\w+)\(/g)) usedBuilders.add(b[1]);
    return `  ${camel(c.col)}: ${expr},`;
  });
  const pkCols = pks.get(table) ?? [];
  const extra = pkCols.length > 1
    ? `, (t) => [primaryKey({ columns: [${pkCols.map((c) => `t.${camel(c)}`).join(", ")}] })]`
    : "";
  if (pkCols.length > 1) usedBuilders.add("primaryKey");
  tableBlocks.push(`export const ${camel(table)} = pgTable("${table}", {\n${lines.join("\n")}\n}${extra});`);
}
const enumBlocks = [...enums].map(
  ([name, values]) =>
    `export const ${camel(name)}Enum = pgEnum("${name}", [${values.map((v) => JSON.stringify(v)).join(", ")}]);`
);
const builderImports = [...usedBuilders].filter((b) => !b.endsWith("Enum") || b === "pgEnum").sort();
const header = `// AUTO-GENERATED by scripts/gen-drizzle-schema.mjs from a pg_dump schema dump.
// Do not edit by hand — regenerate instead. Check constraints, indexes,
// RLS policies, triggers and functions live in the SQL dump, not here.
import { sql } from "drizzle-orm";
import {
${builderImports.map((b) => `  ${b},`).join("\n")}
} from "drizzle-orm/pg-core";
`;
writeFileSync(outPath, `${header}\n${enumBlocks.join("\n")}\n\n${tableBlocks.join("\n\n")}\n`);
console.log(`Wrote ${outPath}: ${tables.size} tables, ${enums.size} enums`);
if (gaps.length) {
  console.log(`Parse gaps (${gaps.length}):`);
  for (const g of gaps) console.log(`  - ${g}`);
}

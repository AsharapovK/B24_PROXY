#!/usr/bin/env node

/**
 * CLI-скрипт backfill связей сделок (public.invoices.deal_id) с контактами Битрикс24.
 * Строго без персональных данных: сохраняет только contact_id и связи deal_id <-> contact_id.
 *
 * Использование:
 *   node scripts/sync-deal-contacts.js [--dry-run] [--apply] [--only-missing] [--limit=N] [--delay-ms=600]
 */

import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const appDir = resolve(__dirname, "..");
const repoDir = resolve(appDir, "../..");

if (process.env.NODE_ENV !== "test" && !process.env.NO_LOAD_ENV && typeof loadEnvFile === "function") {
  const envPath = resolve(appDir, ".env");
  if (existsSync(envPath)) {
    try {
      loadEnvFile(envPath);
    } catch {
      // ignore
    }
  }
}

process.env.PGHOST = process.env.PGHOST || "127.0.0.1";
process.env.PGPORT = process.env.PGPORT || "5437";
process.env.PGDATABASE = process.env.PGDATABASE || "b24_calculations";
process.env.PGUSER = process.env.PGUSER || "b24_proxy";

if (!process.env.PGPASSWORD && !process.env.PGPASSWORD_FILE) {
  const candidateSecrets = [
    resolve(appDir, "../local/secrets/proxy_db_password"),
    resolve(repoDir, "PROXY/local/secrets/proxy_db_password"),
    resolve(repoDir, "postgres/secrets/proxy_db_password"),
  ];
  for (const sec of candidateSecrets) {
    if (existsSync(sec)) {
      process.env.PGPASSWORD_FILE = sec;
      break;
    }
  }
}

const { pool } = await import("../services/requestStore.js");
const { syncDealContactsForDeals } = await import("../services/dealContactsSync.js");

function parseArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const dryRun = argv.includes("--dry-run") || !apply;
  const onlyMissing = argv.includes("--only-missing");
  const limitArg = argv.find((arg) => arg.startsWith("--limit="));
  const delayArg = argv.find((arg) => arg.startsWith("--delay-ms="));

  const parsedLimit = limitArg ? Number.parseInt(limitArg.slice("--limit=".length), 10) : null;
  const parsedDelay = delayArg ? Number.parseInt(delayArg.slice("--delay-ms=".length), 10) : 600;

  return {
    dryRun,
    onlyMissing,
    limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : null,
    delayMs: Number.isFinite(parsedDelay) && parsedDelay >= 0 ? parsedDelay : 600,
  };
}

async function loadDealIds({ onlyMissing, limit }) {
  const query = onlyMissing
    ? `SELECT DISTINCT btrim(i.deal_id) AS deal_id
       FROM public.invoices i
       WHERE i.deal_id IS NOT NULL
         AND btrim(i.deal_id) ~ '^[0-9]+$'
         AND NOT EXISTS (
           SELECT 1
           FROM public.b24_deal_contacts dc
           WHERE dc.deal_id = btrim(i.deal_id)
             AND dc.source IN ('b24_sync', 'b24_manual_fetch')
         )
       ORDER BY deal_id DESC`
    : `SELECT DISTINCT btrim(deal_id) AS deal_id
       FROM public.invoices
       WHERE deal_id IS NOT NULL
         AND btrim(deal_id) ~ '^[0-9]+$'
       ORDER BY deal_id DESC`;

  const res = await pool.query(limit ? `${query} LIMIT $1` : query, limit ? [limit] : []);
  return res.rows.map((r) => r.deal_id);
}

async function main() {
  const opts = parseArgs();
  const startedAt = Date.now();
  console.log(`[DealContactsBackfill] Старт (dryRun=${opts.dryRun}, onlyMissing=${opts.onlyMissing}, limit=${opts.limit ?? "all"})`);

  try {
    const dealIds = await loadDealIds({ onlyMissing: opts.onlyMissing, limit: opts.limit });
    console.log(`[DealContactsBackfill] Найдено уникальных сделок: ${dealIds.length}`);

    let lastLogAt = 0;
    const summary = await syncDealContactsForDeals(dealIds, {
      clientPool: pool,
      delayMs: opts.delayMs,
      dryRun: opts.dryRun,
      source: "b24_sync",
      onProgress: (p) => {
        if (p.processedDeals === p.totalDeals || p.processedDeals - lastLogAt >= 500) {
          lastLogAt = p.processedDeals;
          console.log(`[DealContactsBackfill] Прогресс: ${p.processedDeals}/${p.totalDeals} сделок (синхр.: ${p.dealsSynced}, связей: ${p.linksSaved}, контактов: ${p.uniqueContacts}, ошибок: ${p.errorsCount})`);
        }
      },
    });

    const notFoundErrors = summary.errors.filter((e) => /not found/i.test(String(e.error || "")));
    const fatalErrors = summary.errors.filter((e) => !/not found/i.test(String(e.error || "")));

    const durationSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log("[DealContactsBackfill] Итог:", JSON.stringify({
      durationSeconds: Number(durationSec),
      dryRun: opts.dryRun,
      dealsFound: dealIds.length,
      dealsSynced: summary.dealsSynced,
      dealsWithContacts: summary.dealsWithContacts,
      uniqueContacts: summary.uniqueContacts,
      linksSaved: summary.linksSaved,
      notFoundInB24Count: notFoundErrors.length,
      otherErrorsCount: fatalErrors.length,
      skippedMissingTable: summary.skippedMissingTable,
    }, null, 2));

    if (fatalErrors.length > 0) {
      console.error("[DealContactsBackfill] Критические ошибки (первые 10):", fatalErrors.slice(0, 10));
      process.exitCode = 1;
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

await main();

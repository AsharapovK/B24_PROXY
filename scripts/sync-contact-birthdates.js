#!/usr/bin/env node

/**
 * CLI-скрипт backfill дат рождения (birth_date) для контактов в public.b24_contacts
 * через 50 команд crm.contact.list в одном batch-запросе Bitrix24 (до 2500 контактов за batch).
 *
 * Строго без персональных данных: запрашиваются и сохраняются только contact_id и birth_date.
 *
 * Использование:
 *   node scripts/sync-contact-birthdates.js [--dry-run] [--apply] [--all] [--limit=N] [--delay-ms=550]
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
const { syncContactBirthDates } = await import("../services/dealContactsSync.js");

function parseArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes("--apply");
  const dryRun = argv.includes("--dry-run") || !apply;
  const includeAll = argv.includes("--all");
  const limitArg = argv.find((arg) => arg.startsWith("--limit="));
  const delayArg = argv.find((arg) => arg.startsWith("--delay-ms="));

  const parsedLimit = limitArg ? Number.parseInt(limitArg.slice("--limit=".length), 10) : null;
  const parsedDelay = delayArg ? Number.parseInt(delayArg.slice("--delay-ms=".length), 10) : 550;

  return {
    dryRun,
    includeAll,
    limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : null,
    delayMs: Number.isFinite(parsedDelay) && parsedDelay >= 0 ? parsedDelay : 550,
  };
}

async function loadContactIds({ includeAll, limit }) {
  const query = includeAll
    ? `SELECT contact_id
       FROM public.b24_contacts
       WHERE contact_id ~ '^[0-9]+$'
       ORDER BY contact_id::bigint DESC`
    : `SELECT contact_id
       FROM public.b24_contacts
       WHERE contact_id ~ '^[0-9]+$'
         AND birth_date IS NULL
       ORDER BY contact_id::bigint DESC`;

  const res = await pool.query(limit ? `${query} LIMIT $1` : query, limit ? [limit] : []);
  return res.rows.map((r) => r.contact_id);
}

async function main() {
  const opts = parseArgs();
  const startedAt = Date.now();
  console.log(`[ContactBirthDatesBackfill] Старт (dryRun=${opts.dryRun}, includeAll=${opts.includeAll}, limit=${opts.limit ?? "all"})`);

  try {
    const contactIds = await loadContactIds({ includeAll: opts.includeAll, limit: opts.limit });
    console.log(`[ContactBirthDatesBackfill] Найдено контактов к загрузке: ${contactIds.length}`);

    const summary = await syncContactBirthDates(contactIds, {
      clientPool: pool,
      delayMs: opts.delayMs,
      dryRun: opts.dryRun,
      source: "b24_sync",
      onProgress: (p) => {
        console.log(
          `[ContactBirthDatesBackfill] Прогресс: ${p.processedContacts}/${p.totalContacts} ` +
          `(batch: ${p.batchRequests}, найдено в Б24: ${p.contactsFoundInB24}, с датой рожд.: ${p.birthDatesFound}, сохранено: ${p.birthDatesSaved}, ошибок: ${p.errorsCount})`
        );
      },
    });

    const durationSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log("[ContactBirthDatesBackfill] Итог:", JSON.stringify({
      durationSeconds: Number(durationSec),
      dryRun: opts.dryRun,
      contactsFoundInDb: contactIds.length,
      batchRequests: summary.batchRequests,
      contactsFoundInB24: summary.contactsFoundInB24,
      contactsMissingInB24: summary.contactsMissingInB24,
      birthDatesFound: summary.birthDatesFound,
      birthDatesSaved: summary.birthDatesSaved,
      errorsCount: summary.errors.length,
      skippedMissingTable: summary.skippedMissingTable,
    }, null, 2));

    if (summary.errors.length > 0) {
      console.error("[ContactBirthDatesBackfill] Ошибки (первые 10):", summary.errors.slice(0, 10));
      process.exitCode = 1;
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

await main();

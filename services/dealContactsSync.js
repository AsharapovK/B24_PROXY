/**
 * Синхронизация связей сделок с контактами Bitrix24 (многие-ко-многим).
 *
 * Строго без персональных данных: сохраняет только contact_id и привязки к deal_id
 * в public.b24_contacts и public.b24_deal_contacts, не перезаписывая ранее
 * загруженные birth_date и profile_loaded_at.
 */

import { pool } from "./requestStore.js";

const DEFAULT_WEBHOOK_URL = process.env.B24_WEBHOOK_URL || process.env.B24_WEBHOOK;
const NUMERIC_ID_RE = /^\d+$/;
const BATCH_CHUNK_SIZE = 50;
const CONTACT_LIST_IDS_PER_CMD = 50;
const CONTACT_LIST_CMDS_PER_BATCH = 50;

/**
 * Нормализует дату рождения контакта Битрикс24 в YYYY-MM-DD (или null).
 * Без ПДн: обрабатывает только календарную дату.
 * @param {unknown} rawBirthDate
 * @returns {string | null}
 */
export function normalizeContactBirthDate(rawBirthDate) {
  let normalized = null;
  if (rawBirthDate instanceof Date) {
    if (!Number.isNaN(rawBirthDate.getTime())) {
      const y = rawBirthDate.getFullYear();
      const m = String(rawBirthDate.getMonth() + 1).padStart(2, "0");
      const d = String(rawBirthDate.getDate()).padStart(2, "0");
      normalized = `${y}-${m}-${d}`;
    }
  } else if (typeof rawBirthDate === "string") {
    const trimmed = rawBirthDate.trim();
    if (trimmed) normalized = trimmed;
  }

  if (!normalized) return null;

  const isoMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!isoMatch) return null;

  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const maxYear = new Date().getUTCFullYear() + 1;
  if (!Number.isFinite(year) || year < 1900 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() + 1 !== month
    || checkDate.getUTCDate() !== day
  ) {
    return null;
  }

  return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callBitrixDefault(webhookUrl, method, params = {}) {
  const base = webhookUrl.endsWith("/") ? webhookUrl : `${webhookUrl}/`;
  const url = `${base}${method}.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Bitrix24 API ${method} HTTP ${res.status}: ${text}`);
  }
  return await res.json();
}

/**
 * Нормализует ответ crm.deal.contact.items.get для одной сделки.
 * @param {unknown} rawLinks
 * @returns {Array<{ contactId: string, sortOrder: number, isPrimary: boolean, roleId: number }>}
 */
export function normalizeDealContactBindings(rawLinks) {
  if (!Array.isArray(rawLinks)) return [];
  const byId = new Map();

  for (let idx = 0; idx < rawLinks.length; idx++) {
    const item = rawLinks[idx];
    const contactId = item?.CONTACT_ID !== undefined && item?.CONTACT_ID !== null
      ? String(item.CONTACT_ID).trim()
      : "";
    if (!NUMERIC_ID_RE.test(contactId)) continue;

    const parsedSort = Number(item?.SORT ?? idx * 100);
    const sortOrder = Number.isFinite(parsedSort) ? Math.trunc(parsedSort) : idx * 100;
    const isPrimary = String(item?.IS_PRIMARY || "").toUpperCase() === "Y";
    const parsedRole = Number(item?.ROLE_ID ?? 0);
    const roleId = Number.isFinite(parsedRole) ? Math.trunc(parsedRole) : 0;

    const existing = byId.get(contactId);
    if (!existing) {
      byId.set(contactId, { contactId, sortOrder, isPrimary, roleId });
    } else {
      if (isPrimary) existing.isPrimary = true;
      if (sortOrder < existing.sortOrder) existing.sortOrder = sortOrder;
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return Number(a.contactId) - Number(b.contactId);
  });
}

/**
 * Пакетно запрашивает связи контактов для массива dealId через Bitrix24 batch API.
 * Отличает пустой список контактов сделки ([]) от ошибки команды (result_error).
 */
export async function fetchDealContactsBatch(dealIds, {
  webhookUrl = DEFAULT_WEBHOOK_URL,
  request = callBitrixDefault,
  delayMs = 550,
} = {}) {
  const validDealIds = [...new Set(
    (dealIds || [])
      .map((id) => (id !== undefined && id !== null ? String(id).trim() : ""))
      .filter((id) => NUMERIC_ID_RE.test(id))
  )];

  const byDeal = new Map();
  const errors = [];
  if (validDealIds.length === 0) {
    return { byDeal, errors };
  }

  const targetUrl = webhookUrl || (request !== callBitrixDefault ? "https://b24.mock.invalid/" : undefined);
  if (!targetUrl) {
    throw new Error("B24_WEBHOOK_URL is required");
  }

  for (let i = 0; i < validDealIds.length; i += BATCH_CHUNK_SIZE) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const chunk = validDealIds.slice(i, i + BATCH_CHUNK_SIZE);
    const cmd = {};
    for (const dealId of chunk) {
      cmd[`dc_${dealId}`] = `crm.deal.contact.items.get?id=${dealId}`;
    }

    let batchData;
    try {
      batchData = await request(targetUrl, "batch", { halt: 0, cmd });
    } catch (err) {
      for (const dealId of chunk) {
        errors.push({ dealId, error: `Batch request error: ${err.message}` });
      }
      continue;
    }

    if (batchData?.error) {
      for (const dealId of chunk) {
        errors.push({ dealId, error: String(batchData.error_description || batchData.error) });
      }
      continue;
    }

    const batchResult = batchData?.result?.result || {};
    const batchErrors = batchData?.result?.result_error || {};

    for (const dealId of chunk) {
      const cmdKey = `dc_${dealId}`;
      if (batchErrors[cmdKey]) {
        const errObj = batchErrors[cmdKey];
        errors.push({
          dealId,
          error: String(errObj?.error_description || errObj?.error || errObj || "Batch item error"),
        });
        continue;
      }

      if (!Object.prototype.hasOwnProperty.call(batchResult, cmdKey)) {
        errors.push({ dealId, error: `Missing batch result for deal ${dealId}` });
        continue;
      }

      const bindings = normalizeDealContactBindings(batchResult[cmdKey]);
      byDeal.set(dealId, bindings);
    }
  }

  return { byDeal, errors };
}

/**
 * Транзакционно обновляет связи deal_id <-> contact_id без перезаписи birth_date.
 */
export async function replaceDealContactsInTx(client, dealId, bindings, {
  source = "b24_sync",
} = {}) {
  const normalizedDealId = String(dealId || "").trim();
  if (!NUMERIC_ID_RE.test(normalizedDealId)) return { contactsCount: 0 };

  const cleanBindings = Array.isArray(bindings) ? bindings : [];
  const contactIds = cleanBindings.map((b) => b.contactId);

  if (contactIds.length > 0) {
    await client.query(
      `INSERT INTO public.b24_contacts (contact_id)
       SELECT x
       FROM unnest($1::text[]) AS t(x)
       ON CONFLICT (contact_id) DO UPDATE
         SET updated_at = now()`,
      [contactIds]
    );

    await client.query(
      `INSERT INTO public.b24_deal_contacts (deal_id, contact_id, sort_order, is_primary, role_id, source, synced_at)
       SELECT $1, u.contact_id, u.sort_order, u.is_primary, u.role_id, $6, now()
       FROM unnest($2::text[], $3::int[], $4::boolean[], $5::int[])
         AS u(contact_id, sort_order, is_primary, role_id)
       ON CONFLICT (deal_id, contact_id) DO UPDATE
         SET sort_order = EXCLUDED.sort_order,
             is_primary = EXCLUDED.is_primary,
             role_id = EXCLUDED.role_id,
             source = EXCLUDED.source,
             synced_at = now()`,
      [
        normalizedDealId,
        cleanBindings.map((b) => b.contactId),
        cleanBindings.map((b) => b.sortOrder),
        cleanBindings.map((b) => b.isPrimary),
        cleanBindings.map((b) => b.roleId),
        source,
      ]
    );

    await client.query(
      `DELETE FROM public.b24_deal_contacts
       WHERE deal_id = $1
         AND contact_id <> ALL($2::text[])`,
      [normalizedDealId, contactIds]
    );
  } else {
    await client.query(
      `DELETE FROM public.b24_deal_contacts
       WHERE deal_id = $1`,
      [normalizedDealId]
    );
  }

  return { contactsCount: contactIds.length };
}

/**
 * Пакетно запрашивает BIRTHDATE контактов из Bitrix24 через 50 команд crm.contact.list в batch.
 * Запрашивает строго только поля ID и BIRTHDATE (без ФИО, телефонов, email и прочих ПДн).
 */
export async function fetchContactBirthDatesBatch(contactIds, {
  webhookUrl = DEFAULT_WEBHOOK_URL,
  request = callBitrixDefault,
  delayMs = 550,
  idsPerCommand = CONTACT_LIST_IDS_PER_CMD,
  commandsPerBatch = CONTACT_LIST_CMDS_PER_BATCH,
} = {}) {
  const validIds = [...new Set(
    (contactIds || [])
      .map((id) => (id !== undefined && id !== null ? String(id).trim() : ""))
      .filter((id) => NUMERIC_ID_RE.test(id))
  )];

  const safeIdsPerCmd = Math.max(1, Math.min(50, Math.trunc(idsPerCommand || CONTACT_LIST_IDS_PER_CMD)));
  const safeCmdsPerBatch = Math.max(1, Math.min(50, Math.trunc(commandsPerBatch || CONTACT_LIST_CMDS_PER_BATCH)));

  const birthDates = new Map();
  const missingContactIds = [];
  const errors = [];

  if (validIds.length === 0) {
    return { birthDates, missingContactIds, errors, batchRequests: 0 };
  }

  const targetUrl = webhookUrl || (request !== callBitrixDefault ? "https://b24.mock.invalid/" : undefined);
  if (!targetUrl) {
    throw new Error("B24_WEBHOOK_URL is required");
  }

  const subCommands = [];
  for (let i = 0; i < validIds.length; i += safeIdsPerCmd) {
    const chunkIds = validIds.slice(i, i + safeIdsPerCmd);
    const params = new URLSearchParams();
    chunkIds.forEach((id, idx) => params.append(`filter[@ID][${idx}]`, id));
    params.append("select[0]", "ID");
    params.append("select[1]", "BIRTHDATE");
    params.append("start", "-1");
    subCommands.push({
      key: `cl_${subCommands.length}`,
      ids: chunkIds,
      command: `crm.contact.list?${params.toString()}`,
    });
  }

  let batchRequests = 0;
  for (let i = 0; i < subCommands.length; i += safeCmdsPerBatch) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const batchSlice = subCommands.slice(i, i + safeCmdsPerBatch);
    const cmd = {};
    for (const item of batchSlice) {
      cmd[item.key] = item.command;
    }

    batchRequests++;
    let batchData;
    try {
      batchData = await request(targetUrl, "batch", { halt: 0, cmd });
    } catch (err) {
      for (const item of batchSlice) {
        errors.push({ cmdKey: item.key, contactIds: item.ids, error: `Batch request error: ${err.message}` });
      }
      continue;
    }

    if (batchData?.error) {
      const msg = String(batchData.error_description || batchData.error);
      for (const item of batchSlice) {
        errors.push({ cmdKey: item.key, contactIds: item.ids, error: msg });
      }
      continue;
    }

    const batchResult = batchData?.result?.result || {};
    const batchErrors = batchData?.result?.result_error || {};

    for (const item of batchSlice) {
      if (batchErrors[item.key]) {
        const errObj = batchErrors[item.key];
        errors.push({
          cmdKey: item.key,
          contactIds: item.ids,
          error: String(errObj?.error_description || errObj?.error || errObj || "Batch item error"),
        });
        continue;
      }

      if (!Object.prototype.hasOwnProperty.call(batchResult, item.key)) {
        errors.push({
          cmdKey: item.key,
          contactIds: item.ids,
          error: `Missing batch result for ${item.key}`,
        });
        continue;
      }

      const rawRows = Array.isArray(batchResult[item.key]) ? batchResult[item.key] : [];
      const seenInCmd = new Set();
      for (const row of rawRows) {
        const cid = row?.ID !== undefined && row?.ID !== null ? String(row.ID).trim() : "";
        if (!NUMERIC_ID_RE.test(cid)) continue;
        seenInCmd.add(cid);
        birthDates.set(cid, normalizeContactBirthDate(row?.BIRTHDATE));
      }

      for (const reqId of item.ids) {
        if (!seenInCmd.has(reqId)) {
          missingContactIds.push(reqId);
        }
      }
    }
  }

  return { birthDates, missingContactIds, errors, batchRequests };
}

/**
 * Транзакционно сохраняет только contact_id и birth_date в public.b24_contacts (без ПДн).
 * Не перезаписывает уже известную дату рождения на null и не затрагивает profile_loaded_at.
 */
export async function upsertContactBirthDatesInTx(client, contactBirthDates, {
  source = "b24_sync",
} = {}) {
  const safeSource = source === "b24_manual_fetch" ? "b24_manual_fetch" : "b24_sync";
  const entries = contactBirthDates instanceof Map
    ? [...contactBirthDates.entries()].map(([contactId, birthDate]) => ({ contactId, birthDate }))
    : Array.isArray(contactBirthDates)
      ? contactBirthDates
      : [];

  const clean = entries
    .map((e) => ({
      contactId: e?.contactId !== undefined && e?.contactId !== null ? String(e.contactId).trim() : "",
      birthDate: normalizeContactBirthDate(e?.birthDate),
    }))
    .filter((e) => NUMERIC_ID_RE.test(e.contactId));

  if (clean.length === 0) {
    return { contactsUpdated: 0, birthDatesSaved: 0 };
  }

  const withBirthDateCount = clean.filter((e) => e.birthDate !== null).length;

  await client.query(
    `INSERT INTO public.b24_contacts (contact_id, birth_date, birth_date_source, updated_at)
     SELECT
       u.contact_id,
       u.birth_date::date,
       CASE WHEN u.birth_date IS NOT NULL THEN $3 ELSE NULL END,
       now()
     FROM unnest($1::text[], $2::text[]) AS u(contact_id, birth_date)
     ON CONFLICT (contact_id) DO UPDATE
       SET birth_date = COALESCE(EXCLUDED.birth_date, public.b24_contacts.birth_date),
           birth_date_source = CASE
             WHEN EXCLUDED.birth_date IS NOT NULL THEN $3
             ELSE public.b24_contacts.birth_date_source
           END,
           updated_at = now()`,
    [
      clean.map((e) => e.contactId),
      clean.map((e) => e.birthDate),
      safeSource,
    ]
  );

  return {
    contactsUpdated: clean.length,
    birthDatesSaved: withBirthDateCount,
  };
}

/**
 * Синхронизирует даты рождения контактов через 50 crm.contact.list в batch и сохраняет в БД.
 */
export async function syncContactBirthDates(contactIds, {
  webhookUrl = DEFAULT_WEBHOOK_URL,
  clientPool = pool,
  request = callBitrixDefault,
  delayMs = 550,
  source = "b24_sync",
  dryRun = false,
  idsPerCommand = CONTACT_LIST_IDS_PER_CMD,
  commandsPerBatch = CONTACT_LIST_CMDS_PER_BATCH,
  onProgress = null,
} = {}) {
  const validIds = [...new Set(
    (contactIds || [])
      .map((id) => (id !== undefined && id !== null ? String(id).trim() : ""))
      .filter((id) => NUMERIC_ID_RE.test(id))
  )];

  const safeIdsPerCmd = Math.max(1, Math.min(50, Math.trunc(idsPerCommand || CONTACT_LIST_IDS_PER_CMD)));
  const safeCmdsPerBatch = Math.max(1, Math.min(50, Math.trunc(commandsPerBatch || CONTACT_LIST_CMDS_PER_BATCH)));
  const contactsPerBatch = safeIdsPerCmd * safeCmdsPerBatch;

  if (validIds.length === 0) {
    return {
      contactsRequested: 0,
      contactsFoundInB24: 0,
      contactsMissingInB24: 0,
      birthDatesFound: 0,
      birthDatesSaved: 0,
      batchRequests: 0,
      errors: [],
      skippedMissingTable: false,
    };
  }

  let contactsFoundInB24 = 0;
  let contactsMissingInB24 = 0;
  let birthDatesFound = 0;
  let birthDatesSaved = 0;
  let batchRequests = 0;
  let skippedMissingTable = false;
  const allErrors = [];

  for (let i = 0; i < validIds.length; i += contactsPerBatch) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const chunk = validIds.slice(i, i + contactsPerBatch);
    const {
      birthDates,
      missingContactIds,
      errors,
      batchRequests: chunkBatches,
    } = await fetchContactBirthDatesBatch(chunk, {
      webhookUrl,
      request,
      delayMs: 0,
      idsPerCommand: safeIdsPerCmd,
      commandsPerBatch: safeCmdsPerBatch,
    });

    batchRequests += chunkBatches;
    allErrors.push(...errors);
    contactsFoundInB24 += birthDates.size;
    contactsMissingInB24 += missingContactIds.length;

    let chunkWithBirthDate = 0;
    for (const bd of birthDates.values()) {
      if (bd) chunkWithBirthDate++;
    }
    birthDatesFound += chunkWithBirthDate;

    if (!dryRun && !skippedMissingTable && birthDates.size > 0) {
      const client = await clientPool.connect();
      try {
        await client.query("BEGIN");
        const saved = await upsertContactBirthDatesInTx(client, birthDates, { source });
        await client.query("COMMIT");
        birthDatesSaved += saved.birthDatesSaved;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err?.code === "42P01") {
          skippedMissingTable = true;
        } else {
          throw err;
        }
      } finally {
        client.release();
      }
    }

    if (typeof onProgress === "function") {
      onProgress({
        processedContacts: Math.min(i + chunk.length, validIds.length),
        totalContacts: validIds.length,
        contactsFoundInB24,
        contactsMissingInB24,
        birthDatesFound,
        birthDatesSaved,
        batchRequests,
        errorsCount: allErrors.length,
      });
    }
  }

  return {
    contactsRequested: validIds.length,
    contactsFoundInB24,
    contactsMissingInB24,
    birthDatesFound,
    birthDatesSaved: skippedMissingTable ? 0 : birthDatesSaved,
    batchRequests,
    errors: allErrors,
    skippedMissingTable,
  };
}

/**
 * Синхронизирует связи сделок с контактами для списка dealId.
 * Обрабатывает и коммитит данные порциями по 50 сделок, чтобы не держать длинную транзакцию.
 * При syncBirthDates=true дополнительно подтягивает birth_date (без ПДн) для контактов без даты рождения.
 * Безопасно пропускает запись при отсутствии миграции 018 (PostgreSQL 42P01).
 */
export async function syncDealContactsForDeals(dealIds, {
  webhookUrl = DEFAULT_WEBHOOK_URL,
  clientPool = pool,
  request = callBitrixDefault,
  delayMs = 550,
  source = "b24_sync",
  dryRun = false,
  syncBirthDates = true,
  onProgress = null,
} = {}) {
  const validDealIds = [...new Set(
    (dealIds || [])
      .map((id) => (id !== undefined && id !== null ? String(id).trim() : ""))
      .filter((id) => NUMERIC_ID_RE.test(id))
  )];

  if (validDealIds.length === 0) {
    return {
      dealsRequested: 0,
      dealsSynced: 0,
      dealsWithContacts: 0,
      linksSaved: 0,
      uniqueContacts: 0,
      birthDatesSynced: 0,
      errors: [],
      skippedMissingTable: false,
    };
  }

  const uniqueContacts = new Set();
  const allErrors = [];
  let dealsSynced = 0;
  let dealsWithContacts = 0;
  let linksSaved = 0;
  let birthDatesSynced = 0;
  let skippedMissingTable = false;

  for (let i = 0; i < validDealIds.length; i += BATCH_CHUNK_SIZE) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const chunk = validDealIds.slice(i, i + BATCH_CHUNK_SIZE);
    const { byDeal, errors } = await fetchDealContactsBatch(chunk, {
      webhookUrl,
      request,
      delayMs: 0,
    });
    allErrors.push(...errors);

    const chunkContactIds = new Set();
    for (const bindings of byDeal.values()) {
      if (bindings.length > 0) dealsWithContacts++;
      linksSaved += bindings.length;
      for (const b of bindings) {
        uniqueContacts.add(b.contactId);
        chunkContactIds.add(b.contactId);
      }
    }

    let missingBirthDateContactIds = [];
    if (!dryRun && !skippedMissingTable && byDeal.size > 0) {
      const client = await clientPool.connect();
      try {
        await client.query("BEGIN");
        for (const [dealId, bindings] of byDeal.entries()) {
          await replaceDealContactsInTx(client, dealId, bindings, { source });
        }
        if (syncBirthDates && chunkContactIds.size > 0) {
          const missingRes = await client.query(
            `SELECT contact_id
             FROM public.b24_contacts
             WHERE contact_id = ANY($1::text[])
               AND birth_date IS NULL`,
            [[...chunkContactIds]]
          );
          missingBirthDateContactIds = (missingRes?.rows || [])
            .map((r) => (r?.contact_id ? String(r.contact_id).trim() : ""))
            .filter((id) => NUMERIC_ID_RE.test(id));
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err?.code === "42P01") {
          skippedMissingTable = true;
        } else {
          throw err;
        }
      } finally {
        client.release();
      }
    }

    if (!dryRun && !skippedMissingTable && syncBirthDates && missingBirthDateContactIds.length > 0) {
      try {
        const bdSummary = await syncContactBirthDates(missingBirthDateContactIds, {
          webhookUrl,
          clientPool,
          request,
          delayMs,
          source: "b24_sync",
          dryRun: false,
        });
        birthDatesSynced += bdSummary.birthDatesSaved;
      } catch (err) {
        console.warn("[DealContactsSync] Не удалось догрузить birth_date контактов:", err?.message || err);
      }
    }

    if (!skippedMissingTable) {
      dealsSynced += byDeal.size;
    }

    if (typeof onProgress === "function") {
      onProgress({
        processedDeals: Math.min(i + chunk.length, validDealIds.length),
        totalDeals: validDealIds.length,
        dealsSynced,
        linksSaved,
        uniqueContacts: uniqueContacts.size,
        birthDatesSynced,
        errorsCount: allErrors.length,
      });
    }
  }

  return {
    dealsRequested: validDealIds.length,
    dealsSynced: skippedMissingTable ? 0 : dealsSynced,
    dealsWithContacts: skippedMissingTable ? 0 : dealsWithContacts,
    linksSaved: skippedMissingTable ? 0 : linksSaved,
    uniqueContacts: uniqueContacts.size,
    birthDatesSynced: skippedMissingTable ? 0 : birthDatesSynced,
    errors: allErrors,
    skippedMissingTable,
  };
}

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
 * Синхронизирует связи сделок с контактами для списка dealId.
 * Обрабатывает и коммитит данные порциями по 50 сделок, чтобы не держать длинную транзакцию.
 * Безопасно пропускает запись при отсутствии миграции 018 (PostgreSQL 42P01).
 */
export async function syncDealContactsForDeals(dealIds, {
  webhookUrl = DEFAULT_WEBHOOK_URL,
  clientPool = pool,
  request = callBitrixDefault,
  delayMs = 550,
  source = "b24_sync",
  dryRun = false,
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
      errors: [],
      skippedMissingTable: false,
    };
  }

  const uniqueContacts = new Set();
  const allErrors = [];
  let dealsSynced = 0;
  let dealsWithContacts = 0;
  let linksSaved = 0;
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

    for (const bindings of byDeal.values()) {
      if (bindings.length > 0) dealsWithContacts++;
      linksSaved += bindings.length;
      for (const b of bindings) uniqueContacts.add(b.contactId);
    }

    if (!dryRun && !skippedMissingTable && byDeal.size > 0) {
      const client = await clientPool.connect();
      try {
        await client.query("BEGIN");
        for (const [dealId, bindings] of byDeal.entries()) {
          await replaceDealContactsInTx(client, dealId, bindings, { source });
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
    errors: allErrors,
    skippedMissingTable,
  };
}

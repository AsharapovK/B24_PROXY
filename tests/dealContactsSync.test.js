import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.NO_LOAD_ENV = "1";

const {
  normalizeDealContactBindings,
  fetchDealContactsBatch,
  syncDealContactsForDeals,
} = await import("../services/dealContactsSync.js");

const {
  scheduleDealContactsSync,
  getWebhookStatus,
  clearPendingSyncs,
  resetWebhookStatus,
} = await import("../services/webhookSyncService.js");

function createContactsMockPool(initialContacts = [], initialLinks = []) {
  const contacts = new Map(initialContacts.map((c) => [String(c.contact_id), { ...c }]));
  const links = new Map(initialLinks.map((l) => [`${l.deal_id}:${l.contact_id}`, { ...l }]));
  const queries = [];

  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (sql.startsWith("BEGIN") || sql.startsWith("COMMIT") || sql.startsWith("ROLLBACK")) {
        return { rowCount: 0, rows: [] };
      }

      if (sql.includes("INSERT INTO public.b24_contacts")) {
        const ids = params[0] || [];
        for (const id of ids) {
          const existing = contacts.get(id);
          if (existing) {
            existing.updated_at = new Date();
          } else {
            contacts.set(id, {
              contact_id: id,
              birth_date: null,
              profile_loaded_at: null,
              updated_at: new Date(),
            });
          }
        }
        return { rowCount: ids.length, rows: [] };
      }

      if (sql.includes("INSERT INTO public.b24_deal_contacts")) {
        const [dealId, contactIds, sortOrders, isPrimaries, roleIds, source] = params;
        for (let i = 0; i < contactIds.length; i++) {
          links.set(`${dealId}:${contactIds[i]}`, {
            deal_id: dealId,
            contact_id: contactIds[i],
            sort_order: sortOrders[i],
            is_primary: isPrimaries[i],
            role_id: roleIds[i],
            source,
          });
        }
        return { rowCount: contactIds.length, rows: [] };
      }

      if (sql.includes("DELETE FROM public.b24_deal_contacts")) {
        const dealId = params[0];
        const keep = new Set(params[1] || []);
        let removed = 0;
        for (const [k, v] of links.entries()) {
          if (v.deal_id === dealId && !keep.has(v.contact_id)) {
            links.delete(k);
            removed++;
          }
        }
        return { rowCount: removed, rows: [] };
      }

      return { rowCount: 0, rows: [] };
    },
    release: () => {},
  };

  return {
    contacts,
    links,
    queries,
    connect: async () => client,
  };
}

test("normalizeDealContactBindings orders primary first, deduplicates, and ignores non-numeric IDs", () => {
  const normalized = normalizeDealContactBindings([
    { CONTACT_ID: "bad", SORT: 10, IS_PRIMARY: "Y" },
    { CONTACT_ID: 202, SORT: 200, IS_PRIMARY: "N", ROLE_ID: 0 },
    { CONTACT_ID: "101", SORT: 300, IS_PRIMARY: "Y", ROLE_ID: 1 },
    { CONTACT_ID: "202", SORT: 100, IS_PRIMARY: "N", ROLE_ID: 0 },
  ]);

  assert.deepEqual(normalized, [
    { contactId: "101", sortOrder: 300, isPrimary: true, roleId: 1 },
    { contactId: "202", sortOrder: 100, isPrimary: false, roleId: 0 },
  ]);
});

test("fetchDealContactsBatch batches deals in chunks of 50 and separates empty arrays from batch errors", async () => {
  const dealIds = Array.from({ length: 52 }, (_, idx) => String(1000 + idx));
  const batchCalls = [];

  const mockRequest = async (_url, method, params) => {
    assert.equal(method, "batch");
    batchCalls.push(Object.keys(params.cmd));
    const result = {};
    const resultError = {};
    for (const key of Object.keys(params.cmd)) {
      if (key === "dc_1001") {
        resultError[key] = { error: "NOT_FOUND", error_description: "Deal not found" };
      } else if (key === "dc_1002") {
        result[key] = [];
      } else {
        result[key] = [{ CONTACT_ID: Number(key.slice(3)) + 5000, SORT: 100, IS_PRIMARY: "Y" }];
      }
    }
    return { result: { result, result_error: resultError } };
  };

  const res = await fetchDealContactsBatch(dealIds, {
    webhookUrl: "https://b24.test.invalid/",
    request: mockRequest,
    delayMs: 0,
  });

  assert.equal(batchCalls.length, 2);
  assert.equal(batchCalls[0].length, 50);
  assert.equal(batchCalls[1].length, 2);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].dealId, "1001");
  assert.deepEqual(res.byDeal.get("1002"), []);
  assert.equal(res.byDeal.get("1000")[0].contactId, "6000");
});

test("syncDealContactsForDeals preserves existing birth_date, updates multiple links, removes unlinked, and skips errored deals", async () => {
  const pool = createContactsMockPool(
    [{ contact_id: "55", birth_date: "1990-05-12", profile_loaded_at: "2026-12-01T10:00:00Z" }],
    [
      { deal_id: "100", contact_id: "55", sort_order: 100, is_primary: true, role_id: 0, source: "b24_sync" },
      { deal_id: "100", contact_id: "77", sort_order: 200, is_primary: false, role_id: 0, source: "b24_sync" },
      { deal_id: "200", contact_id: "88", sort_order: 100, is_primary: true, role_id: 0, source: "b24_sync" },
    ]
  );

  const mockRequest = async (_url, method, params) => {
    assert.equal(method, "batch");
    assert.ok(params.cmd.dc_100);
    assert.ok(params.cmd.dc_200);
    return {
      result: {
        result: {
          dc_100: [
            { CONTACT_ID: 55, SORT: 100, IS_PRIMARY: "Y" },
            { CONTACT_ID: 56, SORT: 200, IS_PRIMARY: "N" },
          ],
        },
        result_error: {
          dc_200: { error: "TEMPORARY_ERROR", error_description: "Timeout" },
        },
      },
    };
  };

  const res = await syncDealContactsForDeals(["100", "200"], {
    webhookUrl: "https://b24.test.invalid/",
    clientPool: pool,
    request: mockRequest,
    delayMs: 0,
  });

  assert.equal(res.dealsSynced, 1);
  assert.equal(res.errors.length, 1);
  assert.equal(pool.contacts.get("55").birth_date, "1990-05-12");
  assert.ok(pool.contacts.has("56"));
  assert.ok(pool.links.has("100:55"));
  assert.ok(pool.links.has("100:56"));
  assert.equal(pool.links.has("100:77"), false);
  // Deal 200 had an error, so its existing link must remain intact
  assert.ok(pool.links.has("200:88"));
});

test("syncDealContactsForDeals gracefully handles missing migration table (42P01)", async () => {
  const missingTablePool = {
    connect: async () => ({
      query: async (sql) => {
        if (sql.includes("INSERT INTO public.b24_contacts")) {
          const err = new Error('relation "public.b24_contacts" does not exist');
          err.code = "42P01";
          throw err;
        }
        return { rowCount: 0, rows: [] };
      },
      release: () => {},
    }),
  };

  const res = await syncDealContactsForDeals(["300"], {
    webhookUrl: "https://b24.test.invalid/",
    clientPool: missingTablePool,
    request: async () => ({
      result: {
        result: { dc_300: [{ CONTACT_ID: 99, SORT: 100, IS_PRIMARY: "Y" }] },
        result_error: {},
      },
    }),
    delayMs: 0,
  });

  assert.equal(res.skippedMissingTable, true);
  assert.equal(res.dealsSynced, 0);
});

test("scheduleDealContactsSync debounces multiple updates for the same deal", async () => {
  resetWebhookStatus();
  const batches = [];
  scheduleDealContactsSync("444", {
    debounceMs: 50,
    syncDealsFn: async (ids) => {
      batches.push([...ids]);
      return {};
    },
  });
  scheduleDealContactsSync("444", {
    debounceMs: 50,
    syncDealsFn: async (ids) => {
      batches.push([...ids]);
      return {};
    },
  });
  scheduleDealContactsSync("445", {
    debounceMs: 50,
    syncDealsFn: async (ids) => {
      batches.push([...ids]);
      return {};
    },
  });

  assert.equal(getWebhookStatus().pendingDealContactsCount, 2);
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].sort(), ["444", "445"]);
  assert.equal(getWebhookStatus().pendingDealContactsCount, 0);
  clearPendingSyncs();
});

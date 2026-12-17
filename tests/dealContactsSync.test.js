import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.NO_LOAD_ENV = "1";

const {
  normalizeDealContactBindings,
  normalizeContactBirthDate,
  fetchDealContactsBatch,
  fetchContactBirthDatesBatch,
  syncContactBirthDates,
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

test("normalizeContactBirthDate validates calendar dates and ignores empty or invalid values", () => {
  assert.equal(normalizeContactBirthDate("1979-07-27T03:00:00+03:00"), "1979-07-27");
  assert.equal(normalizeContactBirthDate("2001-11-08"), "2001-11-08");
  assert.equal(normalizeContactBirthDate(""), null);
  assert.equal(normalizeContactBirthDate(null), null);
  assert.equal(normalizeContactBirthDate("2026-02-30"), null);
  assert.equal(normalizeContactBirthDate("1850-01-01"), null);
});

test("fetchContactBirthDatesBatch packs 50 crm.contact.list commands per batch requesting only ID and BIRTHDATE", async () => {
  const contactIds = Array.from({ length: 2600 }, (_, idx) => String(10000 + idx));
  const batchCalls = [];

  const mockRequest = async (_url, method, params) => {
    assert.equal(method, "batch");
    const keys = Object.keys(params.cmd);
    batchCalls.push(keys.length);
    const result = {};
    for (const key of keys) {
      const cmdStr = params.cmd[key];
      assert.ok(cmdStr.startsWith("crm.contact.list?"));
      assert.ok(cmdStr.includes("select%5B0%5D=ID"));
      assert.ok(cmdStr.includes("select%5B1%5D=BIRTHDATE"));
      assert.ok(!cmdStr.includes("NAME"));
      assert.ok(!cmdStr.includes("PHONE"));

      const urlObj = new URL(`https://b24.mock/${cmdStr}`);
      const ids = [];
      for (const [paramKey, paramVal] of urlObj.searchParams.entries()) {
        if (paramKey.startsWith("filter[@ID]")) ids.push(paramVal);
      }
      result[key] = ids
        .filter((id) => id !== "10005")
        .map((id) => ({
          ID: id,
          BIRTHDATE: id === "10001" ? "" : "1992-04-15T03:00:00+03:00",
        }));
    }
    return { result: { result, result_error: {} } };
  };

  const res = await fetchContactBirthDatesBatch(contactIds, {
    webhookUrl: "https://b24.test.invalid/",
    request: mockRequest,
    delayMs: 0,
  });

  // 2600 contacts = 52 commands of 50 -> 2 batch requests (50 commands + 2 commands)
  assert.deepEqual(batchCalls, [50, 2]);
  assert.equal(res.batchRequests, 2);
  assert.equal(res.errors.length, 0);
  assert.equal(res.birthDates.get("10000"), "1992-04-15");
  assert.equal(res.birthDates.get("10001"), null);
  assert.deepEqual(res.missingContactIds, ["10005"]);
});

test("syncContactBirthDates writes birth_date without overwriting existing dates or profile_loaded_at", async () => {
  const contacts = new Map([
    ["10", { contact_id: "10", birth_date: null, birth_date_source: null, profile_loaded_at: null }],
    ["20", { contact_id: "20", birth_date: "1985-03-20", birth_date_source: "b24_manual_fetch", profile_loaded_at: "2026-12-01T10:00:00Z" }],
  ]);

  const pool = {
    connect: async () => ({
      query: async (sql, params = []) => {
        if (sql.includes("INSERT INTO public.b24_contacts")) {
          const [ids, birthDates, src] = params;
          for (let i = 0; i < ids.length; i++) {
            const existing = contacts.get(ids[i]);
            if (existing) {
              if (birthDates[i]) {
                existing.birth_date = birthDates[i];
                existing.birth_date_source = src;
              }
            }
          }
          return { rowCount: ids.length, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
      release: () => {},
    }),
  };

  const summary = await syncContactBirthDates(["10", "20"], {
    webhookUrl: "https://b24.test.invalid/",
    clientPool: pool,
    delayMs: 0,
    request: async (_url, _method, params) => {
      const key = Object.keys(params.cmd)[0];
      return {
        result: {
          result: {
            [key]: [
              { ID: "10", BIRTHDATE: "1998-06-11T03:00:00+03:00" },
              { ID: "20", BIRTHDATE: "" },
            ],
          },
          result_error: {},
        },
      };
    },
  });

  assert.equal(summary.contactsFoundInB24, 2);
  assert.equal(summary.birthDatesFound, 1);
  assert.equal(summary.birthDatesSaved, 1);
  assert.equal(contacts.get("10").birth_date, "1998-06-11");
  assert.equal(contacts.get("10").birth_date_source, "b24_sync");
  assert.equal(contacts.get("10").profile_loaded_at, null);
  assert.equal(contacts.get("20").birth_date, "1985-03-20");
  assert.equal(contacts.get("20").birth_date_source, "b24_manual_fetch");
  assert.equal(contacts.get("20").profile_loaded_at, "2026-12-01T10:00:00Z");
});

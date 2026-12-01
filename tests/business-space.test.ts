import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { db, getData } from "../src/lib/db";
import { categoryFallback } from "../src/lib/category-rules";
import { POST, PATCH } from "../src/app/api/manage/[resource]/route";
import { GET } from "../src/app/api/data/route";
import { syncAll } from "../src/lib/pluggy";

fs.mkdirSync("work", { recursive: true });
const directory = fs.mkdtempSync(
  path.join(process.cwd(), "work", "business-tests-"),
);
process.env.DATABASE_PATH = path.join(directory, "test.sqlite");
const database = db();
after(() => {
  db().close();
});

function req(method: string, resource: string, body: unknown, mode: string) {
  return new NextRequest(
    `http://localhost:3013/api/manage/${resource}?mode=${mode}`,
    {
      method,
      headers: {
        host: "localhost:3013",
        origin: "http://localhost:3013",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
}
const ctx = (resource: string) => ({ params: Promise.resolve({ resource }) });

test("espaço da empresa começa vazio, com categorias próprias", async () => {
  const response = GET(
    new NextRequest("http://localhost:3013/api/data?mode=business", {
      headers: { host: "localhost:3013" },
    }),
  );
  assert.equal(response.status, 200);
  const data = getData("business");
  assert.equal(data.mode, "business");
  assert.equal(data.transactions.length, 0);
  assert.equal(data.accounts.length, 0);
  assert.equal(data.goals.length, 0);
  const names = data.categories.map((row) => row.name);
  assert.ok(names.includes("Receita de serviços"));
  assert.ok(names.includes("Impostos"));
  assert.ok(!names.includes("Pets"));
  // Transferências mantém a chave usada na importação.
  assert.equal(
    categoryFallback(database, "business").transferCategory,
    "Transferências",
  );
});

test("modo desconhecido continua recusado", async () => {
  const response = GET(
    new NextRequest("http://localhost:3013/api/data?mode=empresa", {
      headers: { host: "localhost:3013" },
    }),
  );
  assert.equal(response.status, 400);
});

test("lançamento da empresa não aparece nem é editável no pessoal", async () => {
  const created = await POST(
    req(
      "POST",
      "transactions",
      {
        description: "Nota fiscal cliente",
        amount: 500000,
        kind: "income",
        date: "2026-11-10",
        status: "paid",
        category: "Receita de serviços",
        accountId: null,
      },
      "business",
    ),
    ctx("transactions"),
  );
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal(getData("business").transactions.length, 1);
  assert.ok(!getData("personal").transactions.some((row) => row.id === id));
  assert.ok(!getData("demo").transactions.some((row) => row.id === id));
  const crossEdit = await PATCH(
    req(
      "PATCH",
      "transactions",
      {
        id,
        description: "Alterado pelo pessoal",
        amount: 1,
        kind: "income",
        date: "2026-11-10",
        status: "paid",
        category: "Sem categoria",
        accountId: null,
      },
      "personal",
    ),
    ctx("transactions"),
  );
  assert.equal(crossEdit.status, 404);
});

test("regras de categoria funcionam no espaço da empresa", async () => {
  const category = getData("business").categories.find(
    (row) => row.name === "Impostos",
  )!;
  const created = await POST(
    req(
      "POST",
      "category-rules",
      {
        categoryId: category.id,
        match: "DARF",
        operator: "contains",
        priority: 10,
        active: true,
      },
      "business",
    ),
    ctx("category-rules"),
  );
  assert.equal(created.status, 201);
  assert.ok(
    getData("business").categoryRules.some((row) => row.match === "DARF"),
  );
  assert.ok(
    !getData("personal").categoryRules.some((row) => row.match === "DARF"),
  );
});

test("migração libera a empresa em bancos antigos sem perder regras", () => {
  const before = database
    .prepare("SELECT count(*) AS n FROM category_rules")
    .get() as { n: number };
  // Simula um banco anterior: tabelas com CHECK só de 'personal' e 'demo'.
  database.exec(`
    CREATE TABLE category_rules_old (
      id TEXT PRIMARY KEY,
      mode TEXT NOT NULL CHECK(mode IN ('personal','demo')),
      category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      match_text TEXT NOT NULL,
      match_key TEXT NOT NULL,
      operator TEXT NOT NULL DEFAULT 'contains' CHECK(operator IN ('contains','equals')),
      priority INTEGER NOT NULL DEFAULT 100 CHECK(priority BETWEEN 0 AND 9999),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      UNIQUE(mode, operator, match_key)
    );
    INSERT INTO category_rules_old SELECT id,mode,category_id,match_text,match_key,operator,priority,active
      FROM category_rules WHERE mode<>'business';
    DROP TABLE category_rules;
    ALTER TABLE category_rules_old RENAME TO category_rules;
    DELETE FROM categories WHERE mode='business';
    DELETE FROM plan_settings WHERE mode='business';
    DELETE FROM schema_migrations WHERE version=44;
  `);
  assert.throws(() =>
    database
      .prepare(
        "INSERT INTO category_rules(id,mode,category_id,match_text,match_key) VALUES('x','business','c','a','a')",
      )
      .run(),
  );
  const global = globalThis as unknown as {
    financeDb?: unknown;
    financeDbSchemaVersion?: number;
  };
  database.close();
  global.financeDb = undefined;
  global.financeDbSchemaVersion = undefined;

  const reopened = db();
  const sql = (
    reopened
      .prepare("SELECT sql FROM sqlite_master WHERE name='category_rules'")
      .get() as { sql: string }
  ).sql;
  assert.match(sql, /'business'/);
  const afterCount = reopened
    .prepare("SELECT count(*) AS n FROM category_rules")
    .get() as { n: number };
  // A regra da empresa ("DARF") foi descartada na simulação; as demais ficam.
  assert.equal(afterCount.n, before.n - 1);
  assert.ok(getData("business").categories.length > 0);
});

test("conexões: empresa aceita, demo recusa, e a importação grava no espaço da conexão", async () => {
  const demoAttempt = await POST(
    req(
      "POST",
      "connections",
      { itemId: "20000000-0000-4000-8000-000000000001", name: "Banco" },
      "demo",
    ),
    ctx("connections"),
  );
  assert.equal(demoAttempt.status, 400);

  const itemId = "20000000-0000-4000-8000-000000000002";
  const created = await POST(
    req("POST", "connections", { itemId, name: "Banco PJ" }, "business"),
    ctx("connections"),
  );
  assert.equal(created.status, 201);
  assert.equal(getData("business").connections[0]?.id, itemId);
  assert.equal(getData("personal").connections.length, 0);

  process.env.PLUGGY_CLIENT_ID = "test-client";
  process.env.PLUGGY_CLIENT_SECRET = "test-secret";
  const originalFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth") return Response.json({ apiKey: "k" });
    if (url.pathname.startsWith("/items/"))
      return Response.json({
        id: itemId,
        status: "UPDATED",
        connector: { name: "Banco PJ" },
        consentExpiresAt: "2099-01-01T00:00:00Z",
      });
    if (url.pathname === "/accounts")
      return Response.json({
        page: 1,
        totalPages: 1,
        results: [
          {
            id: "pj-account",
            name: "Conta PJ",
            type: "BANK",
            balance: 9876.54,
            currencyCode: "BRL",
          },
        ],
      });
    if (url.pathname === "/v2/transactions")
      return Response.json({
        next: null,
        results: [
          {
            id: "pj-tx-1",
            description: "Recebimento cliente",
            amount: 1500,
            date: "2026-11-12T12:00:00Z",
            type: "CREDIT",
            status: "POSTED",
            currencyCode: "BRL",
          },
        ],
      });
    if (url.pathname === "/investments")
      return Response.json({ page: 1, totalPages: 1, results: [] });
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  }) as typeof fetch;
  try {
    assert.deepEqual(await syncAll("personal").catch((e) => e.status), 400);
    const [result] = await syncAll("business");
    assert.equal(result.ok, true);
  } finally {
    global.fetch = originalFetch;
  }
  const business = getData("business");
  assert.equal(business.accounts[0]?.id, "pj-account");
  assert.ok(business.transactions.some((row) => row.id === "pj-tx-1"));
  const personal = getData("personal");
  assert.ok(!personal.accounts.some((row) => row.id === "pj-account"));
  assert.ok(!personal.transactions.some((row) => row.id === "pj-tx-1"));
});

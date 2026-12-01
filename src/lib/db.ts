import {
  initializeMerchantAssets,
  listMerchantAssets,
} from "./merchant-assets";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { monthKey } from "./format";
import type {
  Account,
  Category,
  Connection,
  FinanceData,
  Goal,
  Investment,
  Mode,
  PlanSettings,
  Transaction,
} from "./types";
import { planForMonth, shiftMonth } from "./analytics";
import { repairAccountInstitutions } from "./accounts";
import {
  businessCategorySeed,
  cleanTransactionDescription,
  defaultCategorySeed,
} from "./categorize";
import { initializeCategoryRules, listCategoryRules } from "./category-rules";
import {
  listRecurrings,
  normalizeMatchKey,
  reconcileRecurrings,
} from "./recurring";

const emptyPlan = (): PlanSettings => ({
  monthlyLimit: 0,
  fixedCost: 0,
  monthlySavings: 0,
  expectedSalary: 0,
  expectedFreelance: 0,
});

function mapPlanRow(row: Record<string, unknown> | undefined): PlanSettings {
  if (!row) return emptyPlan();
  return {
    monthlyLimit: Number(row.monthlyLimit ?? row.monthly_limit ?? 0),
    fixedCost: Number(row.fixedCost ?? row.fixed_cost ?? 0),
    monthlySavings: Number(row.monthlySavings ?? row.monthly_savings ?? 0),
    expectedSalary: Number(row.expectedSalary ?? row.expected_salary ?? 0),
    expectedFreelance: Number(
      row.expectedFreelance ?? row.expected_freelance ?? 0,
    ),
  };
}

export function listPlanMonths(
  database: Database.Database,
  mode: Mode,
): Record<string, PlanSettings> {
  const rows = database
    .prepare(
      `SELECT month,
              monthly_limit AS monthlyLimit,
              fixed_cost AS fixedCost,
              monthly_savings AS monthlySavings,
              expected_salary AS expectedSalary,
              expected_freelance AS expectedFreelance
       FROM plan_months WHERE mode=? ORDER BY month`,
    )
    .all(mode) as Array<Record<string, unknown> & { month: string }>;
  const plans: Record<string, PlanSettings> = {};
  for (const row of rows) plans[row.month] = mapPlanRow(row);
  return plans;
}

const SCHEMA_VERSION = 44;
const globalDb = globalThis as unknown as {
  financeDb?: Database.Database;
  financeDbSchemaVersion?: number;
};
export function db() {
  if (globalDb.financeDb) {
    if (globalDb.financeDbSchemaVersion === SCHEMA_VERSION)
      return globalDb.financeDb;
    // Hot reload keeps the connection alive when new migrations are added.
    if (
      globalDb.financeDb
        .prepare("SELECT 1 FROM schema_migrations WHERE version=?")
        .get(SCHEMA_VERSION)
    ) {
      globalDb.financeDbSchemaVersion = SCHEMA_VERSION;
      return globalDb.financeDb;
    }
    globalDb.financeDb.close();
    globalDb.financeDb = undefined;
  }
  const onVercel = Boolean(process.env.VERCEL);
  const file =
    process.env.DATABASE_PATH ||
    (onVercel
      ? path.join("/tmp", "clara-finances.sqlite")
      : path.join(process.cwd(), "data", "finances.sqlite"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const database = new Database(file);
  // Em serverless o filesystem é efêmero; DELETE evita arquivos -wal/-shm em /tmp.
  database.pragma(onVercel ? "journal_mode = DELETE" : "journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)",
  );
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=20").get()
  )
    database.exec(`CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
      icon TEXT NOT NULL, budget INTEGER NOT NULL DEFAULT 0 CHECK(budget >= 0))`);
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'personal', name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', last_sync TEXT, error TEXT, consent_expires_at TEXT);
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, institution TEXT NOT NULL,
      type TEXT NOT NULL, balance INTEGER NOT NULL DEFAULT 0, color TEXT NOT NULL DEFAULT '#2563eb',
      currency TEXT NOT NULL DEFAULT 'BRL', item_id TEXT REFERENCES connections(id));
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, description TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK(amount > 0), kind TEXT NOT NULL CHECK(kind IN ('income','expense','transfer')),
      date TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('paid','pending')),
      group_id TEXT NOT NULL REFERENCES groups(id), category TEXT NOT NULL,
      account_id TEXT REFERENCES accounts(id), source TEXT NOT NULL DEFAULT 'manual',
      currency TEXT NOT NULL DEFAULT 'BRL', user_categorized INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS transactions_mode_date ON transactions(mode,date);
    CREATE TABLE IF NOT EXISTS investments (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, institution TEXT NOT NULL,
      type TEXT NOT NULL, balance INTEGER NOT NULL CHECK(balance >= 0), invested INTEGER CHECK(invested >= 0),
      group_id TEXT NOT NULL REFERENCES groups(id), currency TEXT NOT NULL DEFAULT 'BRL', source TEXT NOT NULL DEFAULT 'manual', item_id TEXT REFERENCES connections(id));
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, target INTEGER NOT NULL CHECK(target > 0),
      current INTEGER NOT NULL DEFAULT 0 CHECK(current >= 0), deadline TEXT NOT NULL,
      group_id TEXT NOT NULL REFERENCES groups(id), icon TEXT NOT NULL, color TEXT NOT NULL);
    INSERT OR IGNORE INTO schema_migrations(version) VALUES(1);
  `);
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=2").get()
  ) {
    const columns = database.pragma("table_info(investments)") as {
      name: string;
      notnull: number;
    }[];
    if (columns.find((column) => column.name === "invested")?.notnull)
      database.transaction(() => {
        database.exec(`CREATE TABLE investments_new (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, institution TEXT NOT NULL,
        type TEXT NOT NULL, balance INTEGER NOT NULL CHECK(balance >= 0), invested INTEGER CHECK(invested >= 0),
        group_id TEXT NOT NULL REFERENCES groups(id), currency TEXT NOT NULL DEFAULT 'BRL', source TEXT NOT NULL DEFAULT 'manual', item_id TEXT REFERENCES connections(id));
        INSERT INTO investments_new SELECT id,mode,name,institution,type,balance,CASE WHEN source='pluggy' THEN NULL ELSE invested END,group_id,currency,source,item_id FROM investments;
        DROP TABLE investments;
        ALTER TABLE investments_new RENAME TO investments;`);
      })();
    database.prepare("INSERT INTO schema_migrations(version) VALUES(2)").run();
  }
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=3").get()
  )
    database.transaction(() => {
      database.exec(`
        CREATE TABLE pluggy_webhook_events (
          event_id TEXT PRIMARY KEY, event TEXT NOT NULL, item_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processed','failed')),
          received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, processed_at TEXT, error TEXT);
        INSERT INTO schema_migrations(version) VALUES(3);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=4").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE accounts ADD COLUMN available_credit_limit INTEGER;
        ALTER TABLE accounts ADD COLUMN credit_limit INTEGER;
        UPDATE accounts SET credit_limit=1500000, available_credit_limit=1285210 WHERE id='demo-credit';
        UPDATE accounts SET credit_limit=500000, available_credit_limit=401350 WHERE id='demo-credit-sicredi';
        INSERT INTO schema_migrations(version) VALUES(4);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=5").get()
  )
    database.transaction(() => {
      database.exec(`
        CREATE TABLE plan_settings (
          mode TEXT PRIMARY KEY,
          monthly_limit INTEGER NOT NULL DEFAULT 0 CHECK(monthly_limit >= 0),
          fixed_cost INTEGER NOT NULL DEFAULT 0 CHECK(fixed_cost >= 0),
          monthly_savings INTEGER NOT NULL DEFAULT 0 CHECK(monthly_savings >= 0)
        );
        INSERT OR IGNORE INTO plan_settings(mode, monthly_limit, fixed_cost, monthly_savings)
          VALUES ('personal', 0, 0, 0);
        INSERT OR IGNORE INTO plan_settings(mode, monthly_limit, fixed_cost, monthly_savings)
          VALUES ('demo', 700000, 250000, 150000);
        INSERT INTO schema_migrations(version) VALUES(5);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=6").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE transactions ADD COLUMN installment_number INTEGER;
        ALTER TABLE transactions ADD COLUMN installment_total INTEGER;
        CREATE TABLE recurrings (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('income','expense')),
          type TEXT NOT NULL CHECK(type IN ('fixed','installment')),
          description TEXT NOT NULL,
          amount INTEGER NOT NULL CHECK(amount > 0),
          day_of_month INTEGER NOT NULL CHECK(day_of_month BETWEEN 1 AND 31),
          frequency TEXT NOT NULL DEFAULT 'monthly' CHECK(frequency='monthly'),
          category TEXT NOT NULL,
          group_id TEXT NOT NULL REFERENCES groups(id),
          account_id TEXT REFERENCES accounts(id),
          installment_current INTEGER CHECK(installment_current IS NULL OR installment_current >= 1),
          installment_total INTEGER CHECK(installment_total IS NULL OR installment_total >= 2),
          start_date TEXT,
          end_date TEXT,
          source TEXT NOT NULL CHECK(source IN ('detected','manual')),
          match_key TEXT NOT NULL,
          ignored INTEGER NOT NULL DEFAULT 0 CHECK(ignored IN (0,1)),
          active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
          user_edited INTEGER NOT NULL DEFAULT 0 CHECK(user_edited IN (0,1)),
          currency TEXT NOT NULL DEFAULT 'BRL'
        );
        CREATE INDEX IF NOT EXISTS recurrings_mode_active ON recurrings(mode, active, ignored);
        CREATE UNIQUE INDEX IF NOT EXISTS recurrings_mode_identity
          ON recurrings(mode, kind, type, match_key, ifnull(installment_total, 0));
        INSERT INTO schema_migrations(version) VALUES(6);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=7").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE plan_settings ADD COLUMN expected_salary INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE plan_settings ADD COLUMN expected_freelance INTEGER NOT NULL DEFAULT 0;
        UPDATE plan_settings
          SET expected_salary=880000, expected_freelance=200000
          WHERE mode='personal';
        UPDATE plan_settings
          SET expected_salary=900000, expected_freelance=100000
          WHERE mode='demo';
        INSERT INTO schema_migrations(version) VALUES(7);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=8").get()
  )
    database.transaction(() => {
      database.exec(`
        CREATE TABLE plan_months (
          mode TEXT NOT NULL,
          month TEXT NOT NULL,
          monthly_limit INTEGER NOT NULL DEFAULT 0,
          fixed_cost INTEGER NOT NULL DEFAULT 0,
          monthly_savings INTEGER NOT NULL DEFAULT 0,
          expected_salary INTEGER NOT NULL DEFAULT 0,
          expected_freelance INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (mode, month)
        );
      `);
      const current = monthKey();
      const legacy = database
        .prepare(
          `SELECT mode, monthly_limit, fixed_cost, monthly_savings,
                  expected_salary, expected_freelance
           FROM plan_settings`,
        )
        .all() as Array<{
        mode: string;
        monthly_limit: number;
        fixed_cost: number;
        monthly_savings: number;
        expected_salary: number;
        expected_freelance: number;
      }>;
      const insert = database.prepare(
        `INSERT OR IGNORE INTO plan_months(
           mode, month, monthly_limit, fixed_cost, monthly_savings,
           expected_salary, expected_freelance
         ) VALUES(?,?,?,?,?,?,?)`,
      );
      for (const row of legacy) {
        insert.run(
          row.mode,
          current,
          row.monthly_limit,
          row.fixed_cost,
          row.monthly_savings,
          row.expected_salary,
          row.expected_freelance,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(8)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get()
  )
    database.transaction(() => {
      const txns = database
        .prepare(
          "SELECT id, description FROM transactions WHERE description LIKE '%|%'",
        )
        .all() as Array<{ id: string; description: string }>;
      const updateTxn = database.prepare(
        "UPDATE transactions SET description=? WHERE id=?",
      );
      for (const row of txns) {
        const cleaned = cleanTransactionDescription(row.description);
        if (cleaned !== row.description) updateTxn.run(cleaned, row.id);
      }
      const recurrings = database
        .prepare("SELECT id, description, match_key FROM recurrings")
        .all() as Array<{
        id: string;
        description: string;
        match_key: string;
      }>;
      const updateRecurring = database.prepare(
        "UPDATE recurrings SET description=?, match_key=? WHERE id=?",
      );
      for (const row of recurrings) {
        const cleaned = cleanTransactionDescription(row.description);
        const matchKey = normalizeMatchKey(cleaned);
        if (!matchKey) continue;
        if (cleaned === row.description && matchKey === row.match_key) continue;
        updateRecurring.run(cleaned, matchKey, row.id);
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(9)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=10").get()
  )
    database.transaction(() => {
      repairAccountInstitutions(database);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(10)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=12").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE goals ADD COLUMN image_slug TEXT;
        ALTER TABLE goals ADD COLUMN completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1));
        INSERT INTO schema_migrations(version) VALUES(12);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=11").get()
  )
    database.transaction(() => {
      database.exec(`
        CREATE TABLE categories (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          name TEXT NOT NULL,
          color TEXT NOT NULL,
          image_slug TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          UNIQUE(mode, name)
        );
        CREATE INDEX IF NOT EXISTS categories_mode_sort
          ON categories(mode, sort_order, name);
        INSERT INTO schema_migrations(version) VALUES(11);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=13").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE goals DROP COLUMN group_id;
        INSERT INTO schema_migrations(version) VALUES(13);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=14").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE goals ADD COLUMN description TEXT NOT NULL DEFAULT '';
        INSERT INTO schema_migrations(version) VALUES(14);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=15").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE goals ADD COLUMN category TEXT NOT NULL DEFAULT 'Sem categoria';
        INSERT INTO schema_migrations(version) VALUES(15);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=17").get()
  )
    database.transaction(() => {
      database.exec(`
        ALTER TABLE goals ADD COLUMN created_at TEXT;
        ALTER TABLE goals ADD COLUMN completed_at TEXT;
        INSERT INTO schema_migrations(version) VALUES(17);
      `);
    })();
  for (const mode of ["personal", "demo"] as const) {
    const insertCategory = database.prepare(
      "INSERT OR IGNORE INTO categories(id,mode,name,color,image_slug,sort_order) VALUES(?,?,?,?,?,?)",
    );
    const categorySeed = database
      .prepare("SELECT 1 FROM categories WHERE mode=?")
      .get(mode)
      ? []
      : defaultCategorySeed;
    for (const category of categorySeed) {
      const slug = category.name
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLocaleLowerCase("pt-BR")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      insertCategory.run(
        `${mode}-cat-${slug || category.sortOrder}`,
        mode,
        category.name,
        category.color,
        category.imageSlug,
        category.sortOrder,
      );
    }
  }
  initializeCategoryRules(database, file);
  removeLegacyGroups(database);
  initializeMerchantAssets(database, file);
  if (!database.prepare("SELECT 1 FROM accounts WHERE mode='demo'").get())
    seedDemo(database);
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=21").get()
  )
    database.transaction(() => {
      database.exec(`
        INSERT OR IGNORE INTO investments(id,mode,name,institution,type,balance,invested,currency,source)
          SELECT 'demo-bitcoin','demo','Bitcoin','Carteira digital','OTHER',balance,invested,currency,'manual'
          FROM investments WHERE mode='demo' AND id='demo-cdb';
        DELETE FROM investments WHERE mode='demo' AND id='demo-cdb';
        INSERT INTO schema_migrations(version) VALUES(21);
      `);
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=22").get()
  )
    database.transaction(() => {
      database
        .prepare(
          `
        INSERT OR IGNORE INTO accounts(id,mode,name,institution,type,balance,color,available_credit_limit,credit_limit)
        VALUES('demo-credit-sicredi','demo','Visa Internacional','Sicredi','CREDIT',-98650,'#3fb449',401350,500000)
      `,
        )
        .run();
      const insert = database.prepare(`
        INSERT OR IGNORE INTO transactions(id,mode,description,amount,kind,date,status,category,account_id,source,currency,installment_number,installment_total)
        VALUES(?,'demo',?,?,'expense',?,?,?,'demo-credit-sicredi','manual','BRL',?,?)
      `);
      const currentMonth = monthKey();
      for (let offset = -2; offset <= 5; offset++) {
        const month = shiftMonth(currentMonth, offset);
        const installment = offset + 3;
        const status = offset < 0 ? "paid" : "pending";
        insert.run(
          `demo-sicredi-notebook-${month}`,
          `Amazon Notebook ${installment}/8`,
          42000,
          `${month}-04`,
          status,
          "Compras",
          installment,
          8,
        );
        insert.run(
          `demo-sicredi-market-${month}`,
          "Carrefour",
          28650 + offset * 1200,
          `${month}-07`,
          status,
          "Alimentação",
          null,
          null,
        );
        insert.run(
          `demo-sicredi-fuel-${month}`,
          "Shell",
          18000 + offset * 300,
          `${month}-11`,
          status,
          "Transporte",
          null,
          null,
        );
        insert.run(
          `demo-sicredi-restaurant-${month}`,
          "iFood",
          10000 + offset * 450,
          `${month}-12`,
          status,
          "Restaurantes",
          null,
          null,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(22)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=23").get()
  )
    database.transaction(() => {
      database.prepare("DELETE FROM investments WHERE mode='demo'").run();
      seedDemoInvestments(database);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(23)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=24").get()
  )
    database.transaction(() => {
      database.exec(`
        UPDATE transactions SET category='Contas da casa' WHERE mode='demo' AND category='Moradia';
        UPDATE recurrings SET category='Contas da casa' WHERE mode='demo' AND category='Moradia';
        UPDATE goals SET category='Contas da casa' WHERE mode='demo' AND category='Moradia';
        UPDATE category_rules SET category_id=(SELECT id FROM categories WHERE mode='demo' AND name='Contas da casa')
          WHERE mode='demo' AND category_id IN (SELECT id FROM categories WHERE mode='demo' AND name='Moradia')
          AND EXISTS (SELECT 1 FROM categories WHERE mode='demo' AND name='Contas da casa');
        DELETE FROM categories WHERE mode='demo' AND name='Moradia';
      `);
      const update = database.prepare(
        "UPDATE transactions SET amount=? WHERE mode='demo' AND id=?",
      );
      for (const [id, amount] of [
        ["rent", 350000],
        ["condo", 95000],
        ["electric", 42000],
        ["internet", 18000],
        ["sofa", 65000],
      ] as const) {
        update.run(amount, `demo-${id}`);
        update.run(
          id === "rent" ? amount : Math.round(amount * 0.94),
          `demo-prev-${id}`,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(24)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=25").get()
  )
    database.transaction(() => {
      database
        .prepare(
          `INSERT OR IGNORE INTO accounts(id,mode,name,institution,type,balance,color,available_credit_limit,credit_limit)
        VALUES('demo-credit','demo','Ultravioleta','Nubank','CREDIT',-214790,'#5a1a8f',1285210,1500000)`,
        )
        .run();
      database
        .prepare(
          "DELETE FROM transactions WHERE mode='demo' AND id IN ('demo-iphone','demo-prev-iphone','demo-sofa')",
        )
        .run();
      const insert = database.prepare(`
        INSERT OR IGNORE INTO transactions(id,mode,description,amount,kind,date,status,category,account_id,source,currency,installment_number,installment_total)
        VALUES(?,'demo',?,?,'expense',?,?,?,'demo-credit','manual','BRL',?,?)
      `);
      const currentMonth = monthKey();
      for (let offset = -2; offset <= 5; offset++) {
        const month = shiftMonth(currentMonth, offset);
        const status = offset < 0 ? "paid" : "pending";
        insert.run(
          `demo-nubank-phone-${month}`,
          `Apple iPhone ${offset + 5}/10`,
          40000,
          `${month}-03`,
          status,
          "Compras",
          offset + 5,
          10,
        );
        insert.run(
          `demo-nubank-sofa-${month}`,
          `Magazine Luiza Sofá ${offset + 3}/10`,
          65000,
          `${month}-06`,
          status,
          "Contas da casa",
          offset + 3,
          10,
        );
        insert.run(
          `demo-nubank-market-${month}`,
          "Carrefour",
          48762 + offset * 950,
          `${month}-08`,
          status,
          "Alimentação",
          null,
          null,
        );
        insert.run(
          `demo-nubank-streaming-${month}`,
          "Netflix",
          5590,
          `${month}-10`,
          status,
          "Assinaturas",
          null,
          null,
        );
        insert.run(
          `demo-nubank-travel-${month}`,
          "LATAM",
          55438 + offset * 1750,
          `${month}-12`,
          status,
          "Transporte",
          null,
          null,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(25)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=26").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "UPDATE transactions SET amount=150000 WHERE mode='demo' AND id IN ('demo-rent','demo-prev-rent')",
        )
        .run();
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(26)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=27").get()
  )
    database.transaction(() => {
      const update = database.prepare(
        "UPDATE transactions SET description=? WHERE mode='demo' AND id=?",
      );
      for (const [id, description] of [
        ["market", "Carrefour"],
        ["prev-market", "Carrefour"],
        ["coffee", "Starbucks"],
        ["electric", "RGE Sul"],
        ["prev-electric", "RGE Sul"],
        ["internet", "Unifique"],
        ["prev-internet", "Unifique"],
        ["gym", "Spotify"],
        ["prev-gym", "Spotify"],
        ["dinner", "Outback"],
        ["pharmacy", "Droga Raia"],
        ["sofa", "Magazine Luiza Sofá 1/10"],
        ["iphone", "Apple iPhone 11/12"],
        ["prev-iphone", "Apple iPhone 10/12"],
      ] as const) {
        update.run(description, `demo-${id}`);
      }
      database
        .prepare(
          `UPDATE transactions SET category='Assinaturas', amount=2190
           WHERE mode='demo' AND id IN ('demo-gym','demo-prev-gym')`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description=replace(description, 'Celular ', 'Apple iPhone ')
           WHERE mode='demo' AND id LIKE 'demo-nubank-phone-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='Magazine Luiza ' || description
           WHERE mode='demo' AND id LIKE 'demo-nubank-sofa-%'
             AND description LIKE 'Sofá %'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='Netflix'
           WHERE mode='demo' AND id LIKE 'demo-nubank-streaming-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='LATAM'
           WHERE mode='demo' AND id LIKE 'demo-nubank-travel-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='Carrefour'
           WHERE mode='demo' AND id LIKE 'demo-nubank-market-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description=replace(description, 'Notebook ', 'Amazon Notebook ')
           WHERE mode='demo' AND id LIKE 'demo-sicredi-notebook-%'
             AND description LIKE 'Notebook %'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='Carrefour'
           WHERE mode='demo' AND id LIKE 'demo-sicredi-market-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='Shell'
           WHERE mode='demo' AND id LIKE 'demo-sicredi-fuel-%'`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET description='iFood'
           WHERE mode='demo' AND id LIKE 'demo-sicredi-restaurant-%'`,
        )
        .run();
      const insert = database.prepare(`
        INSERT OR IGNORE INTO transactions(id,mode,description,amount,kind,date,status,category,account_id,source,currency,installment_number,installment_total)
        VALUES(?,'demo',?,?,'expense',?,?,?,'demo-nubank','manual','BRL',NULL,NULL)
      `);
      const currentMonth = monthKey();
      const previousMonth = shiftMonth(currentMonth, -1);
      for (const [id, description, amount, day, category, month] of [
        ["ifood", "iFood", 6740, "13", "Restaurantes", currentMonth],
        [
          "mercadolivre",
          "Mercado Livre",
          15990,
          "14",
          "Compras",
          currentMonth,
        ],
        ["cursor", "Cursor", 10000, "16", "Assinaturas", currentMonth],
        ["ride99", "99 App", 1850, "17", "Transporte", currentMonth],
        [
          "youtube",
          "YouTube Premium",
          3490,
          "19",
          "Assinaturas",
          currentMonth,
        ],
        ["amazon", "Amazon", 8990, "21", "Compras", currentMonth],
        ["prev-ifood", "iFood", 6120, "13", "Restaurantes", previousMonth],
        [
          "prev-cursor",
          "Cursor",
          10000,
          "16",
          "Assinaturas",
          previousMonth,
        ],
      ] as const) {
        insert.run(
          `demo-${id}`,
          description,
          amount,
          `${month}-${day}`,
          "paid",
          category,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(27)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=28").get()
  )
    database.transaction(() => {
      seedDemoCompletedGoals(database);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(28)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=29").get()
  )
    database.transaction(() => {
      const update = database.prepare(
        "UPDATE goals SET category=?, description=? WHERE mode='demo' AND id=?",
      );
      update.run(
        "Investimentos",
        "Seis meses de custos fixos para imprevistos.",
        "demo-reserve",
      );
      update.run(
        "Compras",
        "Passagens e hospedagem para a próxima viagem.",
        "demo-travel",
      );
      update.run(
        "Contas da casa",
        "Entrada do imóvel e reserva para mudança.",
        "demo-home-goal",
      );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(29)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=30").get()
  )
    database.transaction(() => {
      database
        .prepare(
          `UPDATE goals
           SET name=?, description=?, target=?, current=?, icon=?, color=?, category=?
           WHERE mode='demo' AND id='demo-goal-notebook'`,
        )
        .run(
          "MacBook Pro 14\"",
          "MacBook Pro 14\" M4 Pro, 24 GB.",
          1899900,
          1899900,
          "target",
          "#0ea5e9",
          "Compras",
        );
      database
        .prepare("DELETE FROM goals WHERE mode='demo' AND id='demo-goal-bike'")
        .run();
      seedDemoCompletedGoals(database);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(30)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=31").get()
  )
    database.transaction(() => {
      database
        .prepare(
          `UPDATE goals
           SET id='demo-gta', name=?, description=?, target=?, current=?, deadline=?, icon=?, color=?, category=?
           WHERE mode='demo' AND id='demo-reserve'`,
        )
        .run(
          "GTA VI",
          "Edição padrão no lançamento.",
          59900,
          18500,
          `${Number(monthKey().slice(0, 4)) + 1}-05-26`,
          "target",
          "#22c55e",
          "Jogos",
        );
      database
        .prepare(
          `UPDATE goals
           SET name=?, description=?, category=?
           WHERE mode='demo' AND id='demo-travel'`,
        )
        .run(
          "Viagem Europa",
          "Passagens e hospedagem para a Europa.",
          "Compras",
        );
      database
        .prepare(
          `UPDATE goals
           SET name=?, description=?, target=?, current=?, category=?
           WHERE mode='demo' AND id='demo-home-goal'`,
        )
        .run(
          "Fazenda",
          "Compra de uma fazenda.",
          100000000,
          21800000,
          "Contas da casa",
        );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(31)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=32").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "DELETE FROM goals WHERE mode='demo' AND id IN ('demo-goal-english','demo-goal-dental')",
        )
        .run();
      database
        .prepare(
          "UPDATE goals SET image_slug='software' WHERE mode='demo' AND id='demo-goal-notebook'",
        )
        .run();
      database
        .prepare(
          "UPDATE goals SET image_slug='transporte' WHERE mode='demo' AND id='demo-goal-tesla'",
        )
        .run();
      seedDemoCompletedGoals(database);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(32)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=33").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "UPDATE goals SET image_slug='jogos' WHERE mode='demo' AND id='demo-gta'",
        )
        .run();
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(33)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=34").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "DELETE FROM investments WHERE mode='demo' AND id IN ('demo-etf','demo-petr4','demo-itub4')",
        )
        .run();
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(34)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=35").get()
  )
    database.transaction(() => {
      const insert = database.prepare(`
        INSERT OR IGNORE INTO transactions(id,mode,description,amount,kind,date,status,category,account_id,source,currency,installment_number,installment_total)
        VALUES(?,'demo',?,?,'expense',?,?,?,'demo-nubank','manual','BRL',NULL,NULL)
      `);
      const currentMonth = monthKey();
      for (const [id, description, amount, day, category] of [
        ["barber", "Barbearia Corte Fino", 6500, "03", "Barbeiro"],
        ["petz", "Petz", 18990, "11", "Pets"],
        ["adobe", "Adobe Creative Cloud", 8900, "05", "Software"],
        ["steam", "Steam", 12990, "22", "Jogos"],
        ["alura", "Alura", 9900, "08", "Educação"],
        ["bank-fee", "Tarifa TED", 1250, "23", "Taxas"],
      ] as const) {
        insert.run(
          `demo-${id}`,
          description,
          amount,
          `${currentMonth}-${day}`,
          "paid",
          category,
        );
      }
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(35)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=36").get()
  )
    database.transaction(() => {
      const update = database.prepare(
        "UPDATE investments SET balance=?, invested=? WHERE mode='demo' AND id=?",
      );
      for (const [id, balance, invested] of [
        ["demo-bitcoin", 2847391, 2618452],
        ["demo-tesouro", 3482176, 3190840],
        ["demo-tesouro-selic", 2034587, 1927830],
        ["demo-fund", 1523841, 1478920],
      ] as const) {
        update.run(balance, invested, id);
      }
      const insert = database.prepare(
        "INSERT OR IGNORE INTO investments(id,mode,name,institution,type,balance,invested) VALUES(?,'demo',?,?,?,?,?)",
      );
      insert.run(
        "demo-bbas3",
        "BBAS3",
        "XP Investimentos",
        "EQUITY",
        876543,
        812340,
      );
      insert.run(
        "demo-bova11",
        "BOVA11",
        "Clear",
        "ETF",
        1234567,
        1189340,
      );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(36)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=37").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "DELETE FROM investments WHERE mode='demo' AND id='demo-bova11'",
        )
        .run();
      const insert = database.prepare(
        "INSERT OR IGNORE INTO investments(id,mode,name,institution,type,balance,invested) VALUES(?,'demo',?,?,?,?,?)",
      );
      insert.run(
        "demo-etf-ibov",
        "ETF Ibovespa",
        "Clear",
        "ETF",
        1234567,
        1189340,
      );
      insert.run(
        "demo-prev",
        "Previdência PGBL",
        "Itaú",
        "SECURITY",
        1876432,
        1750890,
      );
      insert.run(
        "demo-coe",
        "COE XP Estruturado",
        "XP Investimentos",
        "COE",
        984321,
        1000000,
      );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(37)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=38").get()
  )
    database.transaction(() => {
      database
        .prepare(
          "INSERT OR IGNORE INTO investments(id,mode,name,institution,type,balance,invested) VALUES(?,'demo',?,?,?,?,?)",
        )
        .run(
          "demo-caixinha",
          "Caixinha Reserva",
          "Nubank",
          "FIXED_INCOME",
          642817,
          620000,
        );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(38)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=39").get()
  )
    database.transaction(() => {
      database.exec(`
        UPDATE plan_settings
          SET expected_salary=450000, expected_freelance=120000
          WHERE mode='demo';
        UPDATE plan_months
          SET expected_salary=450000, expected_freelance=120000
          WHERE mode='demo';
        UPDATE categories
          SET image_slug='educacao'
          WHERE name='Educação'
            AND (image_slug IS NULL OR image_slug='');
      `);
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(39)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=40").get()
  )
    database.transaction(() => {
      database.exec(`
        UPDATE plan_settings
          SET monthly_limit=400000, fixed_cost=60000, monthly_savings=40000,
              expected_salary=450000, expected_freelance=120000
          WHERE mode='demo';
        UPDATE plan_months
          SET monthly_limit=400000, fixed_cost=60000, monthly_savings=40000,
              expected_salary=450000, expected_freelance=120000
          WHERE mode='demo';
        UPDATE accounts SET balance=-86400, available_credit_limit=1413600
          WHERE mode='demo' AND id='demo-credit';
        UPDATE accounts SET balance=-51500, available_credit_limit=448500
          WHERE mode='demo' AND id='demo-credit-sicredi';
        UPDATE transactions SET amount=20000
          WHERE mode='demo' AND id LIKE 'demo-nubank-phone-%';
        UPDATE transactions SET amount=25000
          WHERE mode='demo' AND id LIKE 'demo-nubank-sofa-%';
        UPDATE transactions SET amount=15000
          WHERE mode='demo' AND id LIKE 'demo-nubank-market-%';
        UPDATE transactions SET amount=5590
          WHERE mode='demo' AND id LIKE 'demo-nubank-streaming-%';
        UPDATE transactions SET amount=18000
          WHERE mode='demo' AND id LIKE 'demo-nubank-travel-%';
        UPDATE transactions SET amount=20000
          WHERE mode='demo' AND id LIKE 'demo-sicredi-notebook-%';
        UPDATE transactions SET amount=15000
          WHERE mode='demo' AND id LIKE 'demo-sicredi-market-%';
        UPDATE transactions SET amount=12000
          WHERE mode='demo' AND id LIKE 'demo-sicredi-fuel-%';
        UPDATE transactions SET amount=4500
          WHERE mode='demo' AND id LIKE 'demo-sicredi-restaurant-%';
      `);
      const update = database.prepare(
        "UPDATE transactions SET amount=? WHERE mode='demo' AND id=?",
      );
      for (const [id, amount] of [
        ["salary", 450000],
        ["prev-salary", 450000],
        ["freelance", 120000],
        ["rent", 110000],
        ["prev-rent", 110000],
        ["smartfit", 10990],
        ["prev-smartfit", 10990],
        ["amil", 25000],
        ["prev-amil", 25000],
        ["market", 32000],
        ["prev-market", 30100],
        ["coffee", 1800],
        ["uber", 2200],
        ["netflix", 5590],
        ["prev-netflix", 5590],
        ["electric", 15000],
        ["prev-electric", 14100],
        ["internet", 9990],
        ["prev-internet", 9390],
        ["gym", 2190],
        ["prev-gym", 2190],
        ["condo", 35000],
        ["prev-condo", 32900],
        ["iphone", 20000],
        ["prev-iphone", 20000],
        ["sofa", 25000],
        ["dinner", 7900],
        ["pharmacy", 4500],
        ["ifood", 3800],
        ["prev-ifood", 3500],
        ["mercadolivre", 6990],
        ["cursor", 10000],
        ["prev-cursor", 10000],
        ["ride99", 1500],
        ["youtube", 2490],
        ["amazon", 4990],
        ["barber", 5500],
        ["petz", 8900],
        ["adobe", 5500],
        ["steam", 3990],
        ["alura", 9900],
        ["bank-fee", 990],
        ["investment", 50000],
      ] as const) {
        update.run(amount, `demo-${id}`);
      }
      const currentMonth = monthKey();
      const previousMonth = shiftMonth(currentMonth, -1);
      const ensure = database.prepare(`
        INSERT OR IGNORE INTO transactions(
          id,mode,description,amount,kind,date,status,category,account_id,source,currency
        ) VALUES(?,'demo',?,?,?,?,?,?,?,'manual','BRL')
      `);
      ensure.run(
        "demo-smartfit",
        "Smart Fit",
        10990,
        "expense",
        `${currentMonth}-02`,
        "paid",
        "Saúde",
        "demo-nubank",
      );
      ensure.run(
        "demo-prev-smartfit",
        "Smart Fit",
        10990,
        "expense",
        `${previousMonth}-02`,
        "paid",
        "Saúde",
        "demo-nubank",
      );
      ensure.run(
        "demo-amil",
        "AMIL Saúde",
        25000,
        "expense",
        `${currentMonth}-04`,
        "paid",
        "Saúde",
        "demo-nubank",
      );
      ensure.run(
        "demo-prev-amil",
        "AMIL Saúde",
        25000,
        "expense",
        `${previousMonth}-04`,
        "paid",
        "Saúde",
        "demo-nubank",
      );
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(40)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=41").get()
  )
    database.transaction(() => {
      const update = database.prepare(
        "UPDATE transactions SET amount=? WHERE mode='demo' AND id=?",
      );
      update.run(185000, "demo-market");
      update.run(174000, "demo-prev-market");
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(41)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=42").get()
  )
    database.transaction(() => {
      const update = database.prepare(
        "UPDATE transactions SET amount=? WHERE mode='demo' AND id=?",
      );
      for (const [id, amount] of [
        ["market", 140000],
        ["prev-market", 131600],
        ["rent", 100000],
        ["prev-rent", 100000],
        ["condo", 15000],
        ["prev-condo", 14100],
        ["electric", 8000],
        ["prev-electric", 7520],
        ["internet", 4000],
        ["prev-internet", 3760],
        ["sofa", 3000],
      ] as const) {
        update.run(amount, `demo-${id}`);
      }
      database
        .prepare(
          `DELETE FROM transactions
           WHERE mode='demo' AND (
             id LIKE 'demo-nubank-market-%' OR id LIKE 'demo-sicredi-market-%'
           )`,
        )
        .run();
      database
        .prepare(
          `UPDATE transactions SET amount=3000
           WHERE mode='demo' AND id LIKE 'demo-nubank-sofa-%'`,
        )
        .run();
      database
        .prepare(
          "UPDATE accounts SET balance=?, available_credit_limit=? WHERE mode='demo' AND id=?",
        )
        .run(-46590, 1453410, "demo-credit");
      database
        .prepare(
          "UPDATE accounts SET balance=?, available_credit_limit=? WHERE mode='demo' AND id=?",
        )
        .run(-36500, 463500, "demo-credit-sicredi");
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(42)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=43").get()
  )
    database.transaction(() => {
      database
        .prepare(
          `UPDATE transactions
           SET date=printf('%s-10', substr(date, 1, 7))
           WHERE mode='demo' AND id IN ('demo-condo', 'demo-prev-condo')`,
        )
        .run();
      database
        .prepare("INSERT INTO schema_migrations(version) VALUES(43)")
        .run();
    })();
  if (
    !database.prepare("SELECT 1 FROM schema_migrations WHERE version=44").get()
  )
    addBusinessSpace(database);
  globalDb.financeDb = database;
  globalDb.financeDbSchemaVersion = SCHEMA_VERSION;
  return database;
}

/**
 * Espaço da empresa: libera o modo 'business' nas tabelas com CHECK de modo,
 * cria o planejamento vazio e as categorias iniciais. Sem dados fictícios.
 */
function addBusinessSpace(database: Database.Database) {
  const tableSql = (name: string) =>
    (
      database
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
        .get(name) as { sql: string } | undefined
    )?.sql ?? "";
  database.transaction(() => {
    if (!tableSql("category_rules").includes("'business'"))
      database.exec(`
        CREATE TABLE category_rules_next (
          id TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK(mode IN ('personal','demo','business')),
          category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
          match_text TEXT NOT NULL,
          match_key TEXT NOT NULL,
          operator TEXT NOT NULL DEFAULT 'contains' CHECK(operator IN ('contains','equals')),
          priority INTEGER NOT NULL DEFAULT 100 CHECK(priority BETWEEN 0 AND 9999),
          active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
          UNIQUE(mode, operator, match_key)
        );
        INSERT INTO category_rules_next(id,mode,category_id,match_text,match_key,operator,priority,active)
          SELECT id,mode,category_id,match_text,match_key,operator,priority,active FROM category_rules;
        DROP TABLE category_rules;
        ALTER TABLE category_rules_next RENAME TO category_rules;
        CREATE INDEX category_rules_mode_order ON category_rules(mode, active, priority);
        CREATE INDEX category_rules_category ON category_rules(category_id);
      `);
    if (!tableSql("merchant_assets").includes("'business'"))
      database.exec(`
        CREATE TABLE merchant_assets_next (
          mode TEXT NOT NULL CHECK(mode IN ('personal','demo','business')),
          match_text TEXT NOT NULL,
          image_data TEXT NOT NULL,
          PRIMARY KEY(mode, match_text)
        );
        INSERT INTO merchant_assets_next(mode,match_text,image_data)
          SELECT mode,match_text,image_data FROM merchant_assets;
        DROP TABLE merchant_assets;
        ALTER TABLE merchant_assets_next RENAME TO merchant_assets;
      `);
    database
      .prepare(
        "INSERT OR IGNORE INTO plan_settings(mode, monthly_limit, fixed_cost, monthly_savings, expected_salary, expected_freelance) VALUES('business', 0, 0, 0, 0, 0)",
      )
      .run();
    if (!database.prepare("SELECT 1 FROM categories WHERE mode='business'").get()) {
      const insert = database.prepare(
        "INSERT INTO categories(id,mode,name,color,image_slug,sort_order,taxonomy_key) VALUES(?,'business',?,?,?,?,?)",
      );
      for (const category of businessCategorySeed) {
        const slug = category.name
          .normalize("NFD")
          .replace(/\p{M}/gu, "")
          .toLocaleLowerCase("pt-BR")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");
        insert.run(
          `business-cat-${slug}`,
          category.name,
          category.color,
          category.imageSlug,
          category.sortOrder,
          category.taxonomyKey,
        );
      }
    }
    database.prepare("INSERT INTO schema_migrations(version) VALUES(44)").run();
  })();
}

function removeLegacyGroups(database: Database.Database) {
  if (
    database.prepare("SELECT 1 FROM schema_migrations WHERE version=20").get()
  )
    return;
  database.transaction(() => {
    database.exec("DROP INDEX IF EXISTS category_rules_group");
    for (const table of [
      "transactions",
      "investments",
      "recurrings",
      "category_rules",
    ]) {
      const columns = database.pragma(`table_info(${table})`) as {
        name: string;
      }[];
      if (columns.some((column) => column.name === "group_id"))
        database.exec(`ALTER TABLE ${table} DROP COLUMN group_id`);
    }
    database.exec(
      "DROP TABLE IF EXISTS groups; INSERT INTO schema_migrations(version) VALUES(20)",
    );
  })();
}

function seedDemoCompletedGoals(database: Database.Database) {
  if (!database.prepare("SELECT 1 FROM accounts WHERE mode='demo'").get())
    return;
  const month = monthKey();
  const anchor = new Date(`${month}-15T12:00:00`);
  const stamp = (monthsBack: number, day: number) => {
    const date = new Date(anchor);
    date.setMonth(date.getMonth() - monthsBack);
    date.setDate(day);
    return date.toISOString();
  };
  const insert = database.prepare(
    `INSERT OR IGNORE INTO goals(
       id,mode,name,description,target,current,deadline,icon,color,image_slug,completed,category,created_at,completed_at
     ) VALUES(?,'demo',?,?,?,?,?,?,?,?,1,?,?,?)`,
  );
  const completed = [
    [
      "demo-goal-notebook",
      "MacBook Pro 14\"",
      "MacBook Pro 14\" M4 Pro, 24 GB.",
      1899900,
      stamp(10, 8),
      "target",
      "#0ea5e9",
      "software",
      "Compras",
      stamp(14, 3),
      stamp(3, 18),
    ],
    [
      "demo-goal-tesla",
      "Tesla Model 3",
      "Tesla Model 3 RWD.",
      27990000,
      stamp(7, 20),
      "car",
      "#ef4444",
      "transporte",
      "Transporte",
      stamp(18, 2),
      stamp(5, 27),
    ],
  ] as const;
  for (const [
    id,
    name,
    description,
    amount,
    deadline,
    icon,
    color,
    imageSlug,
    category,
    createdAt,
    completedAt,
  ] of completed) {
    insert.run(
      id,
      name,
      description,
      amount,
      amount,
      deadline.slice(0, 10),
      icon,
      color,
      imageSlug,
      category,
      createdAt,
      completedAt,
    );
  }
}

function seedDemoInvestments(database: Database.Database) {
  const insert = database.prepare(
    "INSERT INTO investments(id,mode,name,institution,type,balance,invested) VALUES(?,'demo',?,?,?,?,?)",
  );
  const positions = [
    ["demo-bitcoin", "Bitcoin", "Carteira digital", "OTHER", 2847391, 2618452],
    [
      "demo-tesouro",
      "Tesouro IPCA+ 2029",
      "Itaú",
      "FIXED_INCOME",
      3482176,
      3190840,
    ],
    [
      "demo-tesouro-selic",
      "Tesouro Selic 2029",
      "Itaú",
      "FIXED_INCOME",
      2034587,
      1927830,
    ],
    [
      "demo-fund",
      "Fundo Multimercado",
      "BTG Pactual",
      "MUTUAL_FUND",
      1523841,
      1478920,
    ],
    ["demo-bbas3", "BBAS3", "XP Investimentos", "EQUITY", 876543, 812340],
    [
      "demo-etf-ibov",
      "ETF Ibovespa",
      "Clear",
      "ETF",
      1234567,
      1189340,
    ],
    [
      "demo-prev",
      "Previdência PGBL",
      "Itaú",
      "SECURITY",
      1876432,
      1750890,
    ],
    [
      "demo-coe",
      "COE XP Estruturado",
      "XP Investimentos",
      "COE",
      984321,
      1000000,
    ],
    [
      "demo-caixinha",
      "Caixinha Reserva",
      "Nubank",
      "FIXED_INCOME",
      642817,
      620000,
    ],
  ] as const;
  for (const position of positions) insert.run(...position);
}

function seedDemo(database: Database.Database) {
  const month = monthKey();
  const previous = new Date(month + "-15T12:00:00");
  previous.setMonth(previous.getMonth() - 1);
  const prev = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, "0")}`;
  database.transaction(() => {
    const account = database.prepare(
      "INSERT INTO accounts(id,mode,name,institution,type,balance,color,available_credit_limit,credit_limit) VALUES(?,'demo',?,?,?,?,?,?,?)",
    );
    account.run(
      "demo-nubank",
      "Conta principal",
      "Nubank",
      "BANK",
      830428,
      "#820ad1",
      null,
      null,
    );
    account.run(
      "demo-itau",
      "Conta corrente",
      "Itaú",
      "BANK",
      245000,
      "#f58220",
      null,
      null,
    );
    account.run(
      "demo-credit",
      "Ultravioleta",
      "Nubank",
      "CREDIT",
      -86400,
      "#5a1a8f",
      1413600,
      1500000,
    );
    account.run(
      "demo-credit-sicredi",
      "Visa Internacional",
      "Sicredi",
      "CREDIT",
      -51500,
      "#3fb449",
      448500,
      500000,
    );
    const add = database.prepare(
      "INSERT INTO transactions(id,mode,description,amount,kind,date,status,category,account_id,installment_number,installment_total) VALUES(?,'demo',?,?,?,?,?,?,?,?,?)",
    );
    const rows = [
      [
        "salary",
        "Salário",
        450000,
        "income",
        "05",
        "paid",

        "Salário",
        "demo-nubank",
        null,
        null,
      ],
      [
        "freelance",
        "Projeto freelance",
        120000,
        "income",
        "08",
        "paid",

        "Freelance",
        "demo-itau",
        null,
        null,
      ],
      [
        "rent",
        "Aluguel",
        100000,
        "expense",
        "02",
        "paid",

        "Contas da casa",
        "demo-nubank",
        null,
        null,
      ],
      [
        "smartfit",
        "Smart Fit",
        10990,
        "expense",
        "02",
        "paid",

        "Saúde",
        "demo-nubank",
        null,
        null,
      ],
      [
        "amil",
        "AMIL Saúde",
        25000,
        "expense",
        "04",
        "paid",

        "Saúde",
        "demo-nubank",
        null,
        null,
      ],
      [
        "market",
        "Carrefour",
        140000,
        "expense",
        "09",
        "paid",

        "Alimentação",
        "demo-nubank",
        null,
        null,
      ],
      [
        "coffee",
        "Starbucks",
        1800,
        "expense",
        "10",
        "paid",

        "Restaurantes",
        "demo-nubank",
        null,
        null,
      ],
      [
        "uber",
        "Uber",
        2200,
        "expense",
        "09",
        "paid",

        "Transporte",
        "demo-nubank",
        null,
        null,
      ],
      [
        "netflix",
        "Netflix",
        5590,
        "expense",
        "08",
        "paid",

        "Assinaturas",
        "demo-nubank",
        null,
        null,
      ],
      [
        "electric",
        "RGE Sul",
        8000,
        "expense",
        "12",
        "pending",

        "Contas da casa",
        "demo-nubank",
        null,
        null,
      ],
      [
        "internet",
        "Unifique",
        4000,
        "expense",
        "15",
        "pending",

        "Contas da casa",
        "demo-nubank",
        null,
        null,
      ],
      [
        "gym",
        "Spotify",
        2190,
        "expense",
        "18",
        "pending",

        "Assinaturas",
        "demo-nubank",
        null,
        null,
      ],
      [
        "condo",
        "Condomínio",
        15000,
        "expense",
        "10",
        "pending",

        "Contas da casa",
        "demo-nubank",
        null,
        null,
      ],
      [
        "iphone",
        "Apple iPhone 11/12",
        20000,
        "expense",
        "06",
        "paid",

        "Compras",
        "demo-credit",
        11,
        12,
      ],
      [
        "sofa",
        "Magazine Luiza Sofá 1/10",
        3000,
        "expense",
        "10",
        "pending",

        "Contas da casa",
        "demo-credit",
        1,
        10,
      ],
      [
        "dinner",
        "Outback",
        7900,
        "expense",
        "07",
        "paid",

        "Restaurantes",
        "demo-nubank",
        null,
        null,
      ],
      [
        "pharmacy",
        "Droga Raia",
        4500,
        "expense",
        "06",
        "paid",

        "Saúde",
        "demo-nubank",
        null,
        null,
      ],
      [
        "ifood",
        "iFood",
        3800,
        "expense",
        "13",
        "paid",

        "Restaurantes",
        "demo-nubank",
        null,
        null,
      ],
      [
        "mercadolivre",
        "Mercado Livre",
        6990,
        "expense",
        "14",
        "paid",

        "Compras",
        "demo-nubank",
        null,
        null,
      ],
      [
        "cursor",
        "Cursor",
        10000,
        "expense",
        "16",
        "paid",

        "Assinaturas",
        "demo-nubank",
        null,
        null,
      ],
      [
        "ride99",
        "99 App",
        1500,
        "expense",
        "17",
        "paid",

        "Transporte",
        "demo-nubank",
        null,
        null,
      ],
      [
        "youtube",
        "YouTube Premium",
        2490,
        "expense",
        "19",
        "paid",

        "Assinaturas",
        "demo-nubank",
        null,
        null,
      ],
      [
        "amazon",
        "Amazon",
        4990,
        "expense",
        "21",
        "paid",

        "Compras",
        "demo-nubank",
        null,
        null,
      ],
      [
        "barber",
        "Barbearia Corte Fino",
        5500,
        "expense",
        "03",
        "paid",

        "Barbeiro",
        "demo-nubank",
        null,
        null,
      ],
      [
        "petz",
        "Petz",
        8900,
        "expense",
        "11",
        "paid",

        "Pets",
        "demo-nubank",
        null,
        null,
      ],
      [
        "adobe",
        "Adobe Creative Cloud",
        5500,
        "expense",
        "05",
        "paid",

        "Software",
        "demo-nubank",
        null,
        null,
      ],
      [
        "steam",
        "Steam",
        3990,
        "expense",
        "22",
        "paid",

        "Jogos",
        "demo-nubank",
        null,
        null,
      ],
      [
        "alura",
        "Alura",
        9900,
        "expense",
        "08",
        "paid",

        "Educação",
        "demo-nubank",
        null,
        null,
      ],
      [
        "bank-fee",
        "Tarifa TED",
        990,
        "expense",
        "23",
        "paid",

        "Taxas",
        "demo-nubank",
        null,
        null,
      ],
      [
        "investment",
        "Aporte na reserva",
        50000,
        "transfer",
        "06",
        "paid",

        "Investimentos",
        "demo-nubank",
        null,
        null,
      ],
    ] as const;
    for (const [
      id,
      desc,
      amount,
      kind,
      day,
      status,

      category,
      acc,
      installmentNumber,
      installmentTotal,
    ] of rows)
      add.run(
        `demo-${id}`,
        desc,
        amount,
        kind,
        `${month}-${day}`,
        status,

        category,
        acc,
        installmentNumber,
        installmentTotal,
      );
    const previousRows = rows.filter((row) =>
      [
        "salary",
        "rent",
        "smartfit",
        "amil",
        "netflix",
        "electric",
        "internet",
        "gym",
        "condo",
        "iphone",
      ].includes(String(row[0])),
    );
    for (const [
      id,
      desc,
      amount,
      kind,
      day,
      status,

      category,
      acc,
      installmentNumber,
      installmentTotal,
    ] of previousRows) {
      const prevInstallment =
        installmentNumber != null ? Number(installmentNumber) - 1 : null;
      const prevDesc =
        id === "iphone" && prevInstallment
          ? `Apple iPhone ${prevInstallment}/12`
          : desc;
      add.run(
        `demo-prev-${id}`,
        prevDesc,
        id === "salary" || id === "rent" || id === "smartfit" || id === "amil"
          ? amount
          : Math.round(amount * 0.94),
        kind,
        `${prev}-${day}`,
        status === "pending" ? "paid" : status,

        category,
        acc,
        prevInstallment,
        installmentTotal,
      );
    }
    seedDemoInvestments(database);
    const goal = database.prepare(
      `INSERT INTO goals(
         id,mode,name,description,target,current,deadline,icon,color,image_slug,completed,category,created_at,completed_at
       ) VALUES(?,'demo',?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const year = Number(month.slice(0, 4));
    goal.run(
      "demo-gta",
      "GTA VI",
      "Edição padrão no lançamento.",
      59900,
      18500,
      `${year + 1}-05-26`,
      "target",
      "#22c55e",
      "jogos",
      0,
      "Jogos",
      `${year - 1}-03-12T15:00:00.000Z`,
      null,
    );
    goal.run(
      "demo-travel",
      "Viagem Europa",
      "Passagens e hospedagem para a Europa.",
      1500000,
      620000,
      `${year + 1}-09-01`,
      "plane",
      "#f4a52b",
      null,
      0,
      "Compras",
      `${year - 1}-08-04T15:00:00.000Z`,
      null,
    );
    goal.run(
      "demo-home-goal",
      "Fazenda",
      "Compra de uma fazenda.",
      100000000,
      21800000,
      `${year + 2}-12-01`,
      "house",
      "#8b5cf6",
      null,
      0,
      "Contas da casa",
      `${year - 1}-01-20T15:00:00.000Z`,
      null,
    );
    seedDemoCompletedGoals(database);
    database
      .prepare(
        `INSERT INTO plan_settings(
           mode, monthly_limit, fixed_cost, monthly_savings, expected_salary, expected_freelance
         )
         VALUES('demo', 400000, 60000, 40000, 450000, 120000)
         ON CONFLICT(mode) DO UPDATE SET
           monthly_limit=excluded.monthly_limit,
           fixed_cost=excluded.fixed_cost,
           monthly_savings=excluded.monthly_savings,
           expected_salary=excluded.expected_salary,
           expected_freelance=excluded.expected_freelance`,
      )
      .run();
    const current = monthKey();
    database
      .prepare(
        `INSERT INTO plan_months(
           mode, month, monthly_limit, fixed_cost, monthly_savings,
           expected_salary, expected_freelance
         ) VALUES('demo', ?, 400000, 60000, 40000, 450000, 120000)
         ON CONFLICT(mode, month) DO UPDATE SET
           monthly_limit=excluded.monthly_limit,
           fixed_cost=excluded.fixed_cost,
           monthly_savings=excluded.monthly_savings,
           expected_salary=excluded.expected_salary,
           expected_freelance=excluded.expected_freelance`,
      )
      .run(current);
  })();
}

export function getData(mode: Mode): FinanceData {
  const database = db();
  reconcileRecurrings(database, mode);
  const query = <T>(sql: string) => database.prepare(sql).all(mode) as T[];
  const legacy = mapPlanRow(
    database
      .prepare(
        `SELECT monthly_limit AS monthlyLimit, fixed_cost AS fixedCost,
                monthly_savings AS monthlySavings,
                expected_salary AS expectedSalary,
                expected_freelance AS expectedFreelance
         FROM plan_settings WHERE mode=?`,
      )
      .get(mode) as Record<string, unknown> | undefined,
  );
  const plans = listPlanMonths(database, mode);
  const plan = planForMonth({ plan: legacy, plans }, monthKey());
  return {
    mode,
    categories: query<Category>(
      `SELECT id,name,color,image_slug AS imageSlug,sort_order AS sortOrder,taxonomy_key AS taxonomyKey
       FROM categories WHERE mode=? ORDER BY sort_order, name`,
    ),
    categoryRules: listCategoryRules(database, mode),
    merchantAssets: listMerchantAssets(database, mode),
    accounts: query<Account>(
      "SELECT id,name,institution,type,balance,available_credit_limit AS availableCreditLimit,credit_limit AS creditLimit,color,currency,item_id AS itemId FROM accounts WHERE mode=? ORDER BY rowid",
    ),
    transactions: query<Transaction>(
      `SELECT id,description,amount,kind,date,status,category,account_id AS accountId,source,currency,
              installment_number AS installmentNumber, installment_total AS installmentTotal
       FROM transactions WHERE mode=? ORDER BY date DESC,rowid DESC`,
    ),
    investments: query<Investment>(
      "SELECT id,name,institution,type,balance,invested,currency,source FROM investments WHERE mode=? ORDER BY balance DESC",
    ),
    goals: query<Goal>(
      "SELECT id,name,description,target,current,deadline,icon,color,image_slug AS imageSlug,completed,category,created_at AS createdAt,completed_at AS completedAt FROM goals WHERE mode=? ORDER BY rowid",
    ).map((goal) => ({ ...goal, completed: Boolean(goal.completed) })),
    connections: query<Connection>(
      "SELECT id,name,status,last_sync AS lastSync,error,consent_expires_at AS consentExpiresAt FROM connections WHERE mode=? ORDER BY rowid",
    ),
    recurrings: listRecurrings(database, mode),
    plan,
    plans,
    pluggyConfigured: !!(
      process.env.PLUGGY_CLIENT_ID && process.env.PLUGGY_CLIENT_SECRET
    ),
    updatedAt: new Date().toISOString(),
  };
}

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FinanceData, Transaction } from "../src/lib/types";
import {
  buildCard,
  financeOverview,
  moneyToText,
  searchTransactions,
  searchTransactionsInput,
  showCardInput,
  spendByCategory,
} from "../src/lib/clara-ai-tools";
import { isLocalIntent, isPureNavigation } from "../src/lib/clara-mock-agent";
import { createClaraAiLimiter } from "../src/lib/clara-ai-limit";
import { readClaraStream } from "../src/lib/clara-ai-stream";

function tx(partial: Partial<Transaction> & Pick<Transaction, "id">): Transaction {
  return {
    description: "Lançamento",
    amount: 1_000,
    kind: "expense",
    date: "2026-11-05",
    status: "paid",
    category: "Outros",
    accountId: "acc-1",
    source: "manual",
    currency: "BRL",
    installmentNumber: null,
    installmentTotal: null,
    ...partial,
  };
}

const data: FinanceData = {
  mode: "demo",
  transactions: [
    tx({ id: "1", description: "iFood *Pedido", amount: 4_590, category: "Alimentação", date: "2026-11-03" }),
    tx({ id: "2", description: "IFOOD restaurante", amount: 8_000, category: "Alimentação", date: "2026-10-20" }),
    tx({ id: "3", description: "Aluguel", amount: 250_000, category: "Moradia", date: "2026-11-05" }),
    tx({ id: "4", description: "Salário", amount: 800_000, kind: "income", category: "Renda", date: "2026-11-01" }),
    tx({ id: "5", description: "Internet", amount: 12_000, status: "pending", category: "Contas da casa", date: "2026-11-20" }),
    tx({ id: "6", description: "Pagamento fatura", amount: 99_999, kind: "transfer", category: "Transferências", date: "2026-11-10" }),
    tx({ id: "7", description: "Amazon US", amount: 5_000, currency: "USD", category: "Compras", date: "2026-11-06" }),
  ],
  categories: [
    { id: "c1", name: "Alimentação", color: "#000", imageSlug: null, sortOrder: 1 },
    { id: "c2", name: "Moradia", color: "#000", imageSlug: null, sortOrder: 2 },
  ],
  categoryRules: [],
  accounts: [
    {
      id: "acc-1",
      name: "Conta corrente",
      institution: "Banco Exemplo",
      type: "BANK",
      balance: 123_456,
      availableCreditLimit: null,
      creditLimit: null,
      color: "#000",
      currency: "BRL",
      itemId: null,
    },
  ],
  investments: [],
  goals: [
    {
      id: "g1",
      name: "Viagem",
      target: 500_000,
      current: 125_000,
      deadline: "2027-06-30",
      completed: false,
      createdAt: null,
      completedAt: null,
      category: "",
      description: "",
      imageSlug: null,
      icon: "",
      color: "#000",
    },
  ],
  connections: [],
  recurrings: [],
  plan: {
    monthlyLimit: 0,
    fixedCost: 0,
    monthlySavings: 0,
    expectedSalary: 0,
    expectedFreelance: 0,
  },
  plans: {},
  pluggyConfigured: false,
  updatedAt: "2026-11-30T00:00:00Z",
};

test("buscar_lancamentos ignora acento e caixa e soma só BRL", () => {
  const result = searchTransactions(data, { texto: "ifood" });
  assert.equal(result.encontrados, 2);
  assert.equal(result.totais_brl.saidas.replace(/\s/g, " "), "R$ 125,90");
  assert.equal(result.lancamentos[0].data, "2026-11-03");
});

test("buscar_lancamentos filtra por período, tipo e situação", () => {
  const november = searchTransactions(data, {
    de: "2026-11-01",
    ate: "2026-11-30",
    tipo: "expense",
    situacao: "pending",
  });
  assert.equal(november.encontrados, 1);
  assert.equal(november.lancamentos[0].descricao, "Internet");
});

test("buscar_lancamentos respeita limite e ordena por valor", () => {
  const result = searchTransactions(data, { ordenar: "valor", limite: 2 });
  assert.equal(result.encontrados, data.transactions.length);
  assert.equal(result.mostrando, 2);
  assert.equal(result.lancamentos[0].descricao, "Salário");
});

test("entrada das ferramentas rejeita campos e formatos inválidos", () => {
  assert.equal(searchTransactionsInput.safeParse({ limite: 500 }).success, false);
  assert.equal(searchTransactionsInput.safeParse({ de: "11/2026" }).success, false);
  assert.equal(searchTransactionsInput.safeParse({ sql: "drop" }).success, false);
  assert.equal(showCardInput.safeParse({ tipo: "excluir_tudo" }).success, false);
  assert.equal(showCardInput.safeParse({ tipo: "metas", mes: "2026-13" }).success, false);
});

test("gastos_por_categoria ignora entradas, transferências e outras moedas", () => {
  const result = spendByCategory(data, { de: "2026-11-01", ate: "2026-11-30" });
  assert.deepEqual(
    result.categorias.map((row) => row.categoria),
    ["Moradia", "Contas da casa", "Alimentação"],
  );
  assert.equal(result.total_saidas.replace(/\s/g, " "), "R$ 2.665,90");
});

test("visão geral traz contas e metas em reais", () => {
  const overview = financeOverview(data);
  assert.equal(overview.contas[0].saldo.replace(/\s/g, " "), "R$ 1.234,56");
  assert.equal(overview.metas[0].reservado.replace(/\s/g, " "), "R$ 1.250,00");
});

test("mostrar_cartao reaproveita os cartões do chat", () => {
  const goals = buildCard(data, { tipo: "metas" });
  assert.equal(goals?.type, "goals");
  const biggest = buildCard(data, { tipo: "maior_gasto", mes: "2026-11" });
  assert.equal(biggest?.type, "biggest-expense");
  assert.equal(buildCard(data, { tipo: "maior_gasto", mes: "2020-01" }), null);
});

test("moneyToText converte centavos e remove ids", () => {
  const text = moneyToText({ id: "x", total: 12_345, count: 3, items: [{ amount: 100, accountId: "a" }] });
  assert.deepEqual(
    JSON.parse(JSON.stringify(text).replace(/ /g, " ")),
    { total: "R$ 123,45", count: 3, items: [{ amount: "R$ 1,00" }] },
  );
});

test("ações de interface ficam no agente local; perguntas podem ir para a IA", () => {
  for (const local of [
    "/help",
    "abre metas",
    "me leva pra visão geral",
    "desfazer",
    "exclui o lançamento do mercado",
    "sincroniza o banco",
    "conclui a meta viagem",
  ]) {
    assert.equal(isLocalIntent(local), true, local);
  }
  for (const ai of [
    "quanto gastei com ifood nos últimos 3 meses?",
    "qual foi meu maior gasto em outubro?",
    "estou gastando mais que no mês passado?",
  ]) {
    assert.equal(isLocalIntent(ai), false, ai);
  }
});

test("navegação pura fica local; navegação com pergunta vai para a IA", () => {
  for (const pure of [
    "abre metas",
    "me leva pra visão geral",
    "Abre a tela de lançamentos, por favor",
    "quero ir pra investimentos",
    "volta pra Clara",
  ]) {
    assert.equal(isPureNavigation(pure), true, pure);
    assert.equal(isLocalIntent(pure), true, pure);
  }
  for (const mixed of [
    "mostra meus lançamentos do uber",
    "abre contas e me diz o saldo",
    "abre metas e me fala quanto falta pra viagem",
  ]) {
    assert.equal(isPureNavigation(mixed), false, mixed);
    assert.equal(isLocalIntent(mixed), false, mixed);
  }
});

test("limite por minuto recusa o excesso e libera depois de 60 s", () => {
  let now = 1_000_000;
  const limiter = createClaraAiLimiter({
    perMinute: 2,
    perDay: 100,
    now: () => now,
    today: () => "2026-11-30",
  });
  assert.equal(limiter.take().ok, true);
  now += 1_000;
  assert.equal(limiter.take().ok, true);
  const blocked = limiter.take();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.ok === false && blocked.reason, "minute");
  assert.equal(blocked.ok === false && blocked.retryAfterSeconds, 59);
  now += 59_000;
  assert.equal(limiter.take().ok, true);
});

test("limite diário recusa até virar o dia e recusas não contam", () => {
  let day = "2026-11-30";
  let now = 0;
  const limiter = createClaraAiLimiter({
    perMinute: 100,
    perDay: 2,
    now: () => (now += 120_000),
    today: () => day,
  });
  assert.equal(limiter.take().ok, true);
  assert.equal(limiter.take().ok, true);
  for (let i = 0; i < 3; i++) {
    const blocked = limiter.take();
    assert.equal(blocked.ok === false && blocked.reason, "day");
  }
  day = "2026-12-01";
  assert.equal(limiter.take().ok, true);
});

function ndjson(...events: object[]) {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function streamOf(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test("streaming junta pedaços partidos no meio da linha e do acento", async () => {
  const snapshots: string[] = [];
  const lines = ndjson(
    { type: "text", delta: "Olá, " },
    { type: "text", delta: "meu bem" },
    { type: "done", reply: "Olá, meu bem.", view: "goals" },
  );
  const bytes = new TextEncoder().encode(lines);
  // Cortes no meio do JSON e no meio do "á" (2 bytes em UTF-8).
  const accent = bytes.indexOf(0xc3);
  const cuts = [5, accent + 1, 40, 61];
  const parts: Uint8Array[] = [];
  let last = 0;
  for (const cut of [...cuts, bytes.length]) {
    parts.push(bytes.slice(last, cut));
    last = cut;
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  const final = await readClaraStream(body, (text) => snapshots.push(text));
  assert.deepEqual(snapshots, ["Olá, ", "Olá, meu bem"]);
  assert.equal(final.reply, "Olá, meu bem.");
  assert.equal(final.view, "goals");
});

test("streaming propaga erro do servidor e fluxo interrompido", async () => {
  await assert.rejects(
    readClaraStream(
      streamOf([
        ndjson(
          { type: "text", delta: "Oi" },
          { type: "error", error: "Falhou." },
        ),
      ]),
      () => {},
    ),
    /Falhou\./,
  );
  await assert.rejects(
    readClaraStream(streamOf([ndjson({ type: "text", delta: "Oi" })]), () => {}),
    /interrompida/,
  );
});

test("streaming entrega etapas antes do texto e não mistura com a resposta", async () => {
  const statuses: string[] = [];
  const snapshots: string[] = [];
  const final = await readClaraStream(
    streamOf([
      ndjson(
        { type: "status", status: "Buscando lançamentos…" },
        { type: "status", status: "Montando o cartão…" },
        { type: "text", delta: "Pronto." },
        { type: "done", reply: "Pronto." },
      ),
    ]),
    (text) => snapshots.push(text),
    (status) => statuses.push(status),
  );
  assert.deepEqual(statuses, ["Buscando lançamentos…", "Montando o cartão…"]);
  assert.deepEqual(snapshots, ["Pronto."]);
  assert.equal(final.reply, "Pronto.");
});

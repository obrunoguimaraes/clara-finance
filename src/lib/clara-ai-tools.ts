import { z } from "zod";
import { displayInstitution } from "@/lib/accounts";
import type { AppPeriod } from "@/lib/analytics";
import {
  balancesInsight,
  biggestExpenseInsight,
  categorySpendInsight,
  goalsInsight,
  netWorthInsight,
  paceInsight,
  pendingBillsInsight,
  periodSummaryInsight,
  recurringsInsight,
  type ClaraAgentCard,
} from "@/lib/clara-agent-insights";
import { localDate, monthKey, money } from "@/lib/format";
import type { ClaraView } from "@/lib/clara-mock-agent";
import type { FinanceData, Transaction } from "@/lib/types";

/**
 * Ferramentas somente leitura que a Clara (LLM) usa para consultar os dados.
 * Funções puras sobre FinanceData: testáveis sem SDK nem rede.
 * Valores saem em texto "R$ 1.234,56" para o modelo não confundir centavos.
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function normalize(text: string) {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("pt-BR");
}

const MONEY_KEYS = new Set([
  "amount",
  "total",
  "balance",
  "income",
  "expenses",
  "pending",
  "paid",
  "dailyAllowance",
  "remaining",
  "spentToDate",
  "monthlyLimit",
  "openInvoices",
  "projectedEndSpend",
  "current",
  "target",
  "change",
  "accountsTotal",
  "investmentsTotal",
  "fixedTotal",
  "installmentTotal",
  "focusAmount",
  "monthExpenseTotal",
  "creditLimit",
  "availableCreditLimit",
]);

/** Converte campos monetários (centavos) em texto BRL, recursivamente. */
export function moneyToText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(moneyToText);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (
      key === "id" ||
      key === "goalId" ||
      key.endsWith("Id")
    ) {
      continue;
    }
    out[key] =
      MONEY_KEYS.has(key) && typeof field === "number"
        ? money(field)
        : moneyToText(field);
  }
  return out;
}

// ---------------------------------------------------------------------------
// buscar_lancamentos

export const searchTransactionsInput = z
  .object({
    texto: z.string().max(80).optional(),
    categoria: z.string().max(80).optional(),
    tipo: z.enum(["income", "expense", "transfer"]).optional(),
    situacao: z.enum(["paid", "pending"]).optional(),
    de: z.string().regex(DATE).optional(),
    ate: z.string().regex(DATE).optional(),
    ordenar: z.enum(["data", "valor"]).optional(),
    limite: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export type SearchTransactionsInput = z.infer<typeof searchTransactionsInput>;

export function searchTransactions(
  data: FinanceData,
  input: SearchTransactionsInput,
) {
  const text = input.texto ? normalize(input.texto) : null;
  const category = input.categoria ? normalize(input.categoria) : null;
  const accounts = new Map(data.accounts.map((row) => [row.id, row]));
  const rows = data.transactions.filter(
    (row) =>
      (!text || normalize(row.description).includes(text)) &&
      (!category || normalize(row.category) === category) &&
      (!input.tipo || row.kind === input.tipo) &&
      (!input.situacao || row.status === input.situacao) &&
      (!input.de || row.date.slice(0, 10) >= input.de) &&
      (!input.ate || row.date.slice(0, 10) <= input.ate),
  );
  const sorted = [...rows].sort((a, b) =>
    input.ordenar === "valor"
      ? b.amount - a.amount
      : b.date.localeCompare(a.date),
  );
  const totals = (kind: Transaction["kind"]) =>
    rows
      .filter((row) => row.kind === kind && row.currency === "BRL")
      .reduce((sum, row) => sum + row.amount, 0);
  const limit = input.limite ?? 20;
  return {
    encontrados: rows.length,
    mostrando: Math.min(limit, rows.length),
    totais_brl: {
      entradas: money(totals("income")),
      saidas: money(totals("expense")),
      transferencias: money(totals("transfer")),
    },
    lancamentos: sorted.slice(0, limit).map((row) => {
      const account = row.accountId ? accounts.get(row.accountId) : undefined;
      return {
        data: row.date.slice(0, 10),
        descricao: row.description,
        valor: money(row.amount, row.currency),
        tipo: row.kind,
        situacao: row.status,
        categoria: row.category,
        conta: account
          ? `${account.name} (${displayInstitution(account, data.connections)})`
          : null,
        parcela:
          row.installmentNumber && row.installmentTotal
            ? `${row.installmentNumber}/${row.installmentTotal}`
            : null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// gastos_por_categoria (intervalo livre, não só mês)

export const spendByCategoryInput = z
  .object({
    de: z.string().regex(DATE),
    ate: z.string().regex(DATE),
  })
  .strict();

export function spendByCategory(
  data: FinanceData,
  input: z.infer<typeof spendByCategoryInput>,
) {
  const totals = new Map<string, { amount: number; count: number }>();
  let total = 0;
  for (const row of data.transactions) {
    const day = row.date.slice(0, 10);
    if (row.kind !== "expense" || row.currency !== "BRL") continue;
    if (day < input.de || day > input.ate) continue;
    const entry = totals.get(row.category) ?? { amount: 0, count: 0 };
    entry.amount += row.amount;
    entry.count += 1;
    totals.set(row.category, entry);
    total += row.amount;
  }
  return {
    periodo: { de: input.de, ate: input.ate },
    total_saidas: money(total),
    categorias: [...totals.entries()]
      .sort((a, b) => b[1].amount - a[1].amount)
      .map(([name, entry]) => ({
        categoria: name,
        valor: money(entry.amount),
        lancamentos: entry.count,
        percentual: total ? Math.round((entry.amount / total) * 1000) / 10 : 0,
      })),
  };
}

// ---------------------------------------------------------------------------
// visao_geral: contas, investimentos, metas, recorrências e categorias

export function financeOverview(data: FinanceData) {
  return {
    hoje: localDate(),
    contas: data.accounts.map((row) => ({
      nome: row.name,
      instituicao: displayInstitution(row, data.connections),
      tipo: row.type,
      saldo: money(row.balance, row.currency),
      limite_disponivel:
        row.availableCreditLimit === null
          ? null
          : money(row.availableCreditLimit, row.currency),
    })),
    investimentos: data.investments.map((row) => ({
      nome: row.name,
      instituicao: displayInstitution({ ...row, itemId: null }),
      tipo: row.type,
      saldo: money(row.balance, row.currency),
    })),
    metas: data.goals.map((row) => ({
      nome: row.name,
      reservado: money(row.current),
      alvo: money(row.target),
      prazo: row.deadline,
      concluida: row.completed,
    })),
    recorrencias: data.recurrings.map((row) => ({
      descricao: row.description,
      tipo: row.kind,
      modalidade: row.type,
      valor: money(row.amount),
      dia: row.dayOfMonth,
      categoria: row.category,
      parcelas:
        row.installmentTotal !== null
          ? `${row.installmentCurrent ?? "?"}/${row.installmentTotal}`
          : null,
    })),
    categorias: data.categories.map((row) => row.name),
    conexoes: data.connections.map((row) => ({
      nome: row.name,
      status: row.status,
      ultima_sincronizacao: row.lastSync,
    })),
  };
}

// ---------------------------------------------------------------------------
// mostrar_cartao: reaproveita os cartões visuais do chat

export const CARD_KINDS = [
  "saldos",
  "patrimonio",
  "ritmo_do_mes",
  "resumo_do_mes",
  "contas_a_pagar",
  "recorrentes",
  "gastos_por_categoria",
  "metas",
  "maior_gasto",
] as const;

export const showCardInput = z
  .object({
    tipo: z.enum(CARD_KINDS),
    mes: z.string().regex(MONTH).optional(),
    categoria: z.string().max(80).optional(),
  })
  .strict();

export function buildCard(
  data: FinanceData,
  input: z.infer<typeof showCardInput>,
): ClaraAgentCard | null {
  const month = input.mes ?? monthKey();
  const period: AppPeriod = { mode: "month", month };
  switch (input.tipo) {
    case "saldos":
      return balancesInsight(data);
    case "patrimonio": {
      const card = netWorthInsight(data);
      return card.empty ? null : card;
    }
    case "ritmo_do_mes": {
      const card = paceInsight(data, month);
      return card.empty ? null : card;
    }
    case "resumo_do_mes":
      return periodSummaryInsight(data, period);
    case "contas_a_pagar": {
      const card = pendingBillsInsight(data, period);
      return card.count > 0 ? card : null;
    }
    case "recorrentes": {
      const card = recurringsInsight(data, month);
      return card.total > 0 || card.topItems.length > 0 ? card : null;
    }
    case "gastos_por_categoria": {
      const focus = input.categoria
        ? (data.categories.find(
            (row) => normalize(row.name) === normalize(input.categoria!),
          )?.name ?? null)
        : null;
      const card = categorySpendInsight(data, month, focus);
      return card.categories.length > 0 ? card : null;
    }
    case "metas": {
      const card = goalsInsight(data);
      return card.goals.length > 0 ? card : null;
    }
    case "maior_gasto":
      return biggestExpenseInsight(data, month);
  }
}

// ---------------------------------------------------------------------------
// abrir_tela

export const OPENABLE_VIEWS = [
  "dashboard",
  "transactions",
  "recurring",
  "investments",
  "goals",
  "categories",
  "accounts",
] as const satisfies readonly ClaraView[];

export const openViewInput = z
  .object({ tela: z.enum(OPENABLE_VIEWS) })
  .strict();

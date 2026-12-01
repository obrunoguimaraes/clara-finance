import { localDate } from "@/lib/format";

/**
 * Teto de perguntas à Clara com IA, para proteger a chave da Anthropic
 * (rede local sem login, preview compartilhado).
 * Contagem em memória: vale por processo. Reiniciar o servidor zera o dia;
 * na Vercel cada instância conta separado.
 */

export type ClaraAiLimitResult =
  | { ok: true }
  | { ok: false; reason: "minute" | "day"; retryAfterSeconds: number };

type Options = {
  perMinute: number;
  perDay: number;
  now?: () => number;
  today?: () => string;
};

export function createClaraAiLimiter({
  perMinute,
  perDay,
  now = Date.now,
  today = () => localDate(),
}: Options) {
  let recent: number[] = [];
  let day = "";
  let dayCount = 0;

  return {
    take(): ClaraAiLimitResult {
      const at = now();
      const currentDay = today();
      if (currentDay !== day) {
        day = currentDay;
        dayCount = 0;
      }
      if (dayCount >= perDay) {
        const midnight = new Date(at);
        midnight.setHours(24, 0, 0, 0);
        return {
          ok: false,
          reason: "day",
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((midnight.getTime() - at) / 1000),
          ),
        };
      }
      recent = recent.filter((time) => at - time < 60_000);
      if (recent.length >= perMinute) {
        return {
          ok: false,
          reason: "minute",
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((recent[0] + 60_000 - at) / 1000),
          ),
        };
      }
      recent.push(at);
      dayCount += 1;
      return { ok: true };
    },
  };
}

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const CLARA_AI_DEFAULT_PER_MINUTE = 10;
export const CLARA_AI_DEFAULT_PER_DAY = 200;

let shared: ReturnType<typeof createClaraAiLimiter> | null = null;

export function claraAiLimiter() {
  shared ??= createClaraAiLimiter({
    perMinute: positiveInt(
      process.env.CLARA_AI_MAX_PER_MINUTE,
      CLARA_AI_DEFAULT_PER_MINUTE,
    ),
    perDay: positiveInt(
      process.env.CLARA_AI_MAX_PER_DAY,
      CLARA_AI_DEFAULT_PER_DAY,
    ),
  });
  return shared;
}

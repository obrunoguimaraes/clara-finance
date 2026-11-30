import Anthropic from "@anthropic-ai/sdk";
import { NextRequest, NextResponse } from "next/server";
import { claraAiEnabled, claraChatRequest, runClaraAi } from "@/lib/clara-ai";
import { claraAiLimiter } from "@/lib/clara-ai-limit";
import { getData } from "@/lib/db";
import { apiError, AppError, guardWrite, modeOf } from "@/lib/http";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  try {
    guardWrite(request);
    const mode = modeOf(request);
    if (!claraAiEnabled())
      throw new AppError("A Clara com IA está desligada.", 503);
    const body = claraChatRequest.parse(await request.json());
    const limit = claraAiLimiter().take();
    if (!limit.ok)
      return NextResponse.json(
        {
          error:
            limit.reason === "day"
              ? "Limite diário de perguntas à Clara com IA atingido."
              : "Muitas perguntas seguidas à Clara com IA. Espere um minuto.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(limit.retryAfterSeconds) },
        },
      );
    const result = await runClaraAi(getData(mode), body);
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError)
      return NextResponse.json(
        { error: "Chave da Anthropic ausente ou inválida." },
        { status: 502 },
      );
    if (error instanceof Anthropic.RateLimitError)
      return NextResponse.json(
        { error: "Limite de uso da Anthropic atingido. Tente em instantes." },
        { status: 429 },
      );
    if (error instanceof Anthropic.APIError) {
      console.error("Falha na Clara com IA", error.status);
      return NextResponse.json(
        { error: "A Clara com IA não respondeu agora." },
        { status: 502 },
      );
    }
    return apiError(error);
  }
}

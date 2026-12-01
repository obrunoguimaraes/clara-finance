import Anthropic from "@anthropic-ai/sdk";
import { NextRequest, NextResponse } from "next/server";
import { claraAiEnabled, claraChatRequest, runClaraAi } from "@/lib/clara-ai";
import { claraAiLimiter } from "@/lib/clara-ai-limit";
import { getData } from "@/lib/db";
import { apiError, AppError, guardWrite, modeOf } from "@/lib/http";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Erros da Anthropic em mensagem e status para o cliente. */
function aiFailure(error: unknown): { error: string; status: number } | null {
  if (error instanceof Anthropic.AuthenticationError)
    return { error: "Chave da Anthropic ausente ou inválida.", status: 502 };
  if (error instanceof Anthropic.RateLimitError)
    return {
      error: "Limite de uso da Anthropic atingido. Tente em instantes.",
      status: 429,
    };
  if (error instanceof Anthropic.APIError) {
    console.error("Falha na Clara com IA", error.status);
    return { error: "A Clara com IA não respondeu agora.", status: 502 };
  }
  return null;
}

/**
 * Com `Accept: application/x-ndjson`, responde em eventos por linha:
 * {type:"status",status} quando uma ferramenta começa, {type:"text",delta}
 * enquanto o texto chega, depois {type:"done",...}
 * ou {type:"error",error}. Sem isso, responde JSON único.
 */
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
    const data = getData(mode);

    if (!request.headers.get("accept")?.includes("application/x-ndjson")) {
      const result = await runClaraAi(data, body);
      return NextResponse.json(result, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: object) =>
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        try {
          const result = await runClaraAi(data, body, {
            onText: (delta) => send({ type: "text", delta }),
            onStatus: (status) => send({ type: "status", status }),
          });
          send({ type: "done", ...result });
        } catch (error) {
          const failure = aiFailure(error);
          if (!failure) console.error("Falha interna na Clara com IA");
          send({
            type: "error",
            error: failure?.error ?? "A Clara com IA não respondeu agora.",
          });
        } finally {
          controller.close();
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    const failure = aiFailure(error);
    if (failure)
      return NextResponse.json(
        { error: failure.error },
        { status: failure.status },
      );
    return apiError(error);
  }
}

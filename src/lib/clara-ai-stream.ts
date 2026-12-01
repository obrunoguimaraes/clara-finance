import type { ClaraAgentCard } from "@/lib/clara-agent-insights";
import type { ClaraView } from "@/lib/clara-mock-agent";

/** Eventos NDJSON de POST /api/clara/chat com Accept: application/x-ndjson. */
export type ClaraStreamEvent =
  | { type: "status"; status: string }
  | { type: "text"; delta: string }
  | { type: "done"; reply: string; card?: ClaraAgentCard; view?: ClaraView }
  | { type: "error"; error: string };

export type ClaraStreamDone = Extract<ClaraStreamEvent, { type: "done" }>;

/**
 * Lê o corpo em eventos por linha. Chama `onText` com o texto acumulado
 * e `onStatus` com a etapa atual.
 * Devolve o evento final; lança erro se vier `error` ou o fluxo acabar antes.
 */
export async function readClaraStream(
  body: ReadableStream<Uint8Array>,
  onText: (snapshot: string) => void,
  onStatus: (status: string) => void = () => {},
): Promise<ClaraStreamDone> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";

  const handle = (line: string): ClaraStreamDone | null => {
    if (!line.trim()) return null;
    const event = JSON.parse(line) as ClaraStreamEvent;
    if (event.type === "status") {
      onStatus(event.status);
      return null;
    }
    if (event.type === "text") {
      text += event.delta;
      onText(text);
      return null;
    }
    if (event.type === "error") throw new Error(event.error);
    return event;
  };

  for (;;) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const final = handle(line);
      if (final) return final;
    }
    if (done) {
      const final = handle(buffer);
      if (final) return final;
      throw new Error("A resposta da Clara com IA foi interrompida.");
    }
  }
}

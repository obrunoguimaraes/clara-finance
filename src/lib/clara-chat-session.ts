import type { ClaraAgentCard } from "@/lib/clara-agent-insights";
import type { ClaraSuggestion, ClaraUndoEntry } from "@/lib/clara-mock-agent";

type ChatRole = "user" | "assistant" | "voice";

export type ClaraChatMessage = {
  id: string;
  role: ChatRole;
  text: string;
  card?: ClaraAgentCard;
  /** Só em `role: "voice"` — início ou fim da sessão. */
  voiceEvent?: "started" | "ended";
  /** Só em `voiceEvent: "ended"` — duração em ms. */
  durationMs?: number;
};

/** inline = página Agente · float = PiP · minimized = pílula */
export type ClaraPresentation = "inline" | "float" | "minimized";

export type ClaraAgentStore = {
  messages: ClaraChatMessage[];
  suggestions: ClaraSuggestion[];
  presentation: ClaraPresentation;
  pending: boolean;
  /** Mensagem da Clara que está chegando em partes (streaming). */
  streamingId: string | null;
  /** Etapa da Clara com IA enquanto espera (ex.: "Buscando lançamentos…"). */
  status: string | null;
  voiceMode: boolean;
  lastUndo: ClaraUndoEntry | null;
};

let store: ClaraAgentStore = {
  messages: [],
  suggestions: [],
  presentation: "inline",
  pending: false,
  streamingId: null,
  status: null,
  voiceMode: false,
  lastUndo: null,
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function patch(partial: Partial<ClaraAgentStore>) {
  store = { ...store, ...partial };
  emit();
}

export function getClaraAgentStore() {
  return store;
}

export function subscribeClaraAgentStore(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getClaraChatMessages() {
  return store.messages;
}

export function setClaraChatMessages(next: ClaraChatMessage[]) {
  patch({ messages: next });
}

export function appendClaraChatMessages(...rows: ClaraChatMessage[]) {
  const messages = [...store.messages, ...rows];
  patch({ messages });
  return messages;
}

/** Atualiza a mensagem com o mesmo id ou acrescenta no fim. */
export function upsertClaraChatMessage(row: ClaraChatMessage) {
  const index = store.messages.findIndex((item) => item.id === row.id);
  const messages =
    index < 0
      ? [...store.messages, row]
      : store.messages.map((item, i) => (i === index ? row : item));
  patch({ messages });
  return messages;
}

export function setClaraStatus(status: string | null) {
  if (store.status === status) return;
  patch({ status });
}

export function setClaraStreamingId(streamingId: string | null) {
  if (store.streamingId === streamingId) return;
  patch({ streamingId });
}

function nextVoiceId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function formatClaraVoiceDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export function appendClaraVoiceStarted() {
  return appendClaraChatMessages({
    id: nextVoiceId("voice-start"),
    role: "voice",
    text: "Sessão de voz iniciada",
    voiceEvent: "started",
  });
}

export function appendClaraVoiceEnded(durationMs: number) {
  const ms = Math.max(0, durationMs);
  return appendClaraChatMessages({
    id: nextVoiceId("voice-end"),
    role: "voice",
    text: "Sessão de voz encerrada",
    voiceEvent: "ended",
    durationMs: ms,
  });
}

export function setClaraSuggestions(next: ClaraSuggestion[]) {
  patch({ suggestions: next });
}

export function setClaraPending(pending: boolean) {
  patch({ pending });
}

export function setClaraPresentation(presentation: ClaraPresentation) {
  patch({ presentation });
}

/** Abre PiP se já houver conversa. */
export function dockClaraAgentToFloat() {
  if (store.messages.length === 0 && !store.pending) return false;
  patch({ presentation: "float" });
  return true;
}

export function minimizeClaraAgent() {
  if (store.presentation === "inline" && store.messages.length === 0) {
    return false;
  }
  patch({ presentation: "minimized" });
  return true;
}

export function expandClaraAgentFloat() {
  patch({ presentation: "float" });
}

export function restoreClaraAgentInline() {
  patch({ presentation: "inline" });
}

export function closeClaraAgentFloat() {
  patch({ presentation: "inline" });
}

/** Limpa a conversa e abre o PiP para um chat novo. */
export function openClaraAgentNewFloatChat() {
  patch({
    messages: [],
    suggestions: [],
    pending: false,
    streamingId: null,
    status: null,
    voiceMode: false,
    presentation: "float",
    lastUndo: null,
  });
}

export function setClaraLastUndo(lastUndo: ClaraUndoEntry | null) {
  patch({ lastUndo });
}

export function getClaraLastUndo() {
  return store.lastUndo;
}

export function setClaraVoiceMode(voiceMode: boolean) {
  patch({ voiceMode });
}

export function toggleClaraVoiceMode() {
  patch({ voiceMode: !store.voiceMode });
}

export function claraAgentHasStarted() {
  return store.messages.length > 0 || store.pending;
}

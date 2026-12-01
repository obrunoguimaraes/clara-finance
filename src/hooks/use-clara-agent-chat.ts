"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { Mutate } from "@/components/finance-form";
import { getClaraAgent } from "@/lib/clara-agent-bridge";
import { completeGoalWithAgentCursor } from "@/lib/clara-agent-cursor";
import { previewSidebarAgentPress } from "@/lib/clara-agent-sidebar-press";
import {
  appendClaraChatMessages,
  getClaraAgentStore,
  setClaraChatMessages,
  setClaraLastUndo,
  setClaraPending,
  setClaraStatus,
  setClaraStreamingId,
  setClaraSuggestions,
  subscribeClaraAgentStore,
  upsertClaraChatMessage,
  type ClaraChatMessage,
} from "@/lib/clara-chat-session";
import { readClaraStream } from "@/lib/clara-ai-stream";
import {
  isLocalIntent,
  openViewSteps,
  runClaraMock,
  wantsClearChat,
  type ClaraMockInput,
  type ClaraMockResult,
  type ClaraView,
} from "@/lib/clara-mock-agent";
import type { FinanceData } from "@/lib/types";

/** null = ainda não sabemos se o servidor tem a Clara com IA ligada. */
let claraAiAvailable: boolean | null = null;

type ChatTurn = { role: "user" | "assistant"; text: string };

/**
 * Ações de interface ficam no agente local. Perguntas vão para a Clara com IA
 * quando o servidor a tiver ligada (CLARA_AI=true); senão, agente local.
 */
async function runClara(
  input: ClaraMockInput,
  history: ChatTurn[],
  onText: (snapshot: string) => void,
  onStatus: (status: string) => void,
): Promise<ClaraMockResult> {
  if (claraAiAvailable === false || isLocalIntent(input.message)) {
    return runClaraMock(input);
  }
  try {
    const response = await fetch(`/api/clara/chat?mode=${input.data.mode}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
      },
      body: JSON.stringify({
        messages: history,
        currentView: input.currentView,
      }),
    });
    if (response.status === 503) {
      claraAiAvailable = false;
      return runClaraMock(input);
    }
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(body.error || "A Clara com IA não respondeu agora.");
    }
    const final = await readClaraStream(response.body, onText, onStatus);
    claraAiAvailable = true;
    return {
      reply: final.reply,
      card: final.card,
      view: final.view,
      steps: final.view ? openViewSteps(final.view) : undefined,
    };
  } catch (error) {
    const local = await runClaraMock(input);
    const reason =
      error instanceof Error ? error.message : "A Clara com IA falhou.";
    return {
      ...local,
      reply: `${reason} Respondi pelo modo simples.\n\n${local.reply}`,
    };
  }
}

function nextId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** After UI SDK nav, put keyboard focus back on the PiP composer. */
function focusClaraPipComposer() {
  if (typeof document === "undefined") return;
  if (getClaraAgentStore().presentation !== "float") return;
  const pip = document.querySelector(
    ".clara-agent-float textarea[aria-label='Mensagem para a Clara']",
  );
  if (pip instanceof HTMLTextAreaElement) {
    pip.focus({ preventScroll: true });
  }
}

async function restorePipFocusAfterNav() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  focusClaraPipComposer();
  // SDK / route paint can steal focus once more — nudge again.
  await new Promise((resolve) => setTimeout(resolve, 180));
  focusClaraPipComposer();
}

export function useClaraAgentStore() {
  return useSyncExternalStore(
    subscribeClaraAgentStore,
    getClaraAgentStore,
    getClaraAgentStore,
  );
}

type SendOptions = {
  data: FinanceData;
  currentView: ClaraView;
  onNavigate: (view: ClaraView) => void;
  mutate: Mutate;
};

export function useClaraAgentChat({
  data,
  currentView,
  onNavigate,
  mutate,
}: SendOptions) {
  const store = useClaraAgentStore();

  const runUiSteps = useCallback(
    async (
      steps: { ref: string; action: string; args?: unknown[] }[] | undefined,
    ) => {
      if (!steps?.length) return;
      try {
        for (const step of steps) {
          const release =
            step.action === "press"
              ? await previewSidebarAgentPress(step.ref)
              : undefined;
          try {
            await getClaraAgent().act({ steps: [step] });
          } finally {
            await release?.();
          }
        }
      } catch {
        // Best-effort for the mock bridge.
      }
    },
    [],
  );

  const clearMessages = useCallback(() => {
    setClaraChatMessages([]);
    setClaraSuggestions([]);
    setClaraLastUndo(null);
    setClaraStreamingId(null);
    setClaraStatus(null);
    setClaraPending(false);
  }, []);

  const send = useCallback(
    async (raw: string): Promise<string | null> => {
      const text = raw.trim();
      if (!text || store.pending) return null;
      if (wantsClearChat(text)) {
        clearMessages();
        return null;
      }
      setClaraSuggestions([]);
      const userMessage: ClaraChatMessage = {
        id: nextId(),
        role: "user",
        text,
      };
      appendClaraChatMessages(userMessage);
      setClaraPending(true);
      try {
        const history: ChatTurn[] = [
          ...store.messages.flatMap((row) =>
            (row.role === "user" || row.role === "assistant") && row.text
              ? [{ role: row.role, text: row.text.slice(0, 4000) }]
              : [],
          ),
          { role: "user" as const, text: text.slice(0, 4000) },
        ];
        const assistantId = nextId();
        const result = await runClara(
          {
            message: text,
            data,
            currentView,
            lastUndo: store.lastUndo,
          },
          history,
          (snapshot) => {
            setClaraStatus(null);
            setClaraStreamingId(assistantId);
            upsertClaraChatMessage({
              id: assistantId,
              role: "assistant",
              text: snapshot,
            });
          },
          setClaraStatus,
        );
        // Troca o texto parcial pela resposta final (com cartão, se houver).
        upsertClaraChatMessage({
          id: assistantId,
          role: "assistant",
          text: result.reply,
          card: result.card,
        });
        setClaraStreamingId(null);

        const changingView = Boolean(
          result.view && result.view !== currentView,
        );
        // Prefer UI SDK press on the nav control; fall back to React navigate.
        if (result.steps?.length) {
          if (changingView) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          await runUiSteps(result.steps);
          if (changingView && result.view) {
            onNavigate(result.view);
          }
        } else if (changingView && result.view) {
          onNavigate(result.view);
        }

        const completeAction =
          result.action?.type === "complete-goal" ? result.action : null;
        if (completeAction) {
          // Wait for Metas only when we just navigated there.
          await new Promise((resolve) =>
            setTimeout(resolve, changingView ? 450 : 80),
          );
          const goal = data.goals.find(
            (row) => row.id === completeAction.goalId,
          );
          if (goal && !goal.completed) {
            const ok = await completeGoalWithAgentCursor({
              id: goal.id,
              name: goal.name,
            });
            if (!ok) {
              appendClaraChatMessages({
                id: nextId(),
                role: "assistant",
                text: "Não consegui concluir a meta agora, meu bem. Tenta de novo pela tela de Metas.",
              });
            }
          }
        }

        if (result.action?.type === "undo") {
          const last = store.lastUndo;
          if (last?.type === "complete-goal") {
            await new Promise((resolve) => setTimeout(resolve, 350));
            const goal = data.goals.find((row) => row.id === last.goalId);
            if (goal?.completed) {
              try {
                await mutate("goals", { ...goal, completed: false }, "PATCH");
                setClaraLastUndo(null);
                appendClaraChatMessages({
                  id: nextId(),
                  role: "assistant",
                  text: `Pronto: “${last.label}” voltou pra ativas.`,
                });
              } catch {
                appendClaraChatMessages({
                  id: nextId(),
                  role: "assistant",
                  text: "Não consegui desfazer agora, meu bem. Olha na tela de Metas.",
                });
              }
            } else {
              setClaraLastUndo(null);
              appendClaraChatMessages({
                id: nextId(),
                role: "assistant",
                text: "Essa meta já não estava concluída. Limpei o desfazer.",
              });
            }
          } else {
            setClaraLastUndo(null);
          }
        }

        if (
          changingView ||
          result.steps?.length ||
          result.action?.type === "complete-goal" ||
          result.action?.type === "undo"
        ) {
          await restorePipFocusAfterNav();
        }

        return result.reply;
      } finally {
        setClaraStreamingId(null);
        setClaraStatus(null);
        setClaraPending(false);
      }
    },
    [
      clearMessages,
      currentView,
      data,
      mutate,
      onNavigate,
      runUiSteps,
      store.lastUndo,
      store.messages,
      store.pending,
    ],
  );

  return { ...store, send, clearMessages };
}

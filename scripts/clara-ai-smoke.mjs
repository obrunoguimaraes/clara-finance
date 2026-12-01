// Teste rápido da Clara com IA contra um servidor já rodando, no modo demo.
// Uso: node scripts/clara-ai-smoke.mjs [porta]
const port = process.argv[2] || "3000";
const questions = [
  "Quanto gastei com alimentação este mês?",
  "Qual foi meu maior gasto do mês passado?",
  "Me mostra como estão as metas",
];

for (const text of questions) {
  const started = Date.now();
  const response = await fetch(
    `http://127.0.0.1:${port}/api/clara/chat?mode=demo`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", text }] }),
    },
  );
  const body = await response.json();
  console.log(`\n> ${text}`);
  console.log(`[${response.status}] ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(body.reply ?? body.error);
  if (body.card) console.log(`cartão: ${body.card.type}`);
  if (body.view) console.log(`tela: ${body.view}`);
}

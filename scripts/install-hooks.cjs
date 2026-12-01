const { execFileSync } = require("node:child_process");
// Sem repositório git (deploy na Vercel, ZIP baixado): não há hook a instalar.
try {
  execFileSync("git", ["rev-parse", "--git-dir"], { stdio: "ignore" });
} catch {
  console.log("Sem repositorio git: hook pre-commit nao instalado.");
  process.exit(0);
}
try {
  const current = execFileSync("git", ["config", "--get", "core.hooksPath"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (current && current !== ".githooks") {
    console.error(
      "Hook existente preservado. Adicione node scripts/check-private-data.cjs ao seu pre-commit.",
    );
    process.exit(1);
  }
} catch (error) {
  if (error.status !== 1) throw error;
}
require("node:fs").chmodSync(".githooks/pre-commit", 0o755);
execFileSync("git", ["config", "core.hooksPath", ".githooks"]);
console.log("Protecao pre-commit instalada.");

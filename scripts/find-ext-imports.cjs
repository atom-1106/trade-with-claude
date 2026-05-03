const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({
  input: fs.createReadStream("dist/cli.mjs"),
  crlfDelay: Infinity,
});
const m = {};
// Only check non-@ant external packages for named imports
const pkgs = [
  "@anthropic-ai/sandbox-runtime",
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/bedrock-sdk",
  "@anthropic-ai/foundry-sdk",
  "@anthropic-ai/vertex-sdk",
  "@anthropic-ai/mcpb",
];
const escaped = pkgs.map((p) => p.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&"));
const pattern = new RegExp(
  'import\\s*\\{([^}]+)\\}\\s*from\\s*"(' + escaped.join("|") + ')([^"]*)"',
  "g",
);
rl.on("line", (line) => {
  let match;
  while ((match = pattern.exec(line)) !== null) {
    const pkg = match[2] + match[3];
    const names = match[1]
      .split(",")
      .map((n) =>
        n
          .trim()
          .split(/\s+as\s+/)[0]
          .trim(),
      )
      .filter(Boolean);
    if (!m[pkg]) m[pkg] = new Set();
    names.forEach((n) => m[pkg].add(n));
  }
});
rl.on("close", () => {
  if (Object.keys(m).length === 0) {
    console.log("No named imports found from these packages");
  }
  for (const [k, v] of Object.entries(m).sort()) {
    console.log(k + ": " + [...v].sort().join(", "));
  }
});

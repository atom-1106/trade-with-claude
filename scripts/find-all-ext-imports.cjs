const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({
  input: fs.createReadStream("dist/cli.mjs"),
  crlfDelay: Infinity,
});
const m = {};
// Check all possible external packages
const re = /import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/g;
const externalPkgs = new Set([
  "@anthropic-ai/sandbox-runtime",
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/bedrock-sdk",
  "@anthropic-ai/foundry-sdk",
  "@anthropic-ai/vertex-sdk",
  "@anthropic-ai/mcpb",
  "@aws-sdk/client-bedrock",
  "@aws-sdk/client-bedrock-runtime",
  "@aws-sdk/client-sts",
  "@aws-sdk/credential-provider-node",
  "@smithy/node-http-handler",
  "@smithy/core",
  "@azure/identity",
  "google-auth-library",
  "audio-capture-napi",
  "color-diff-napi",
  "modifiers-napi",
  "image-processor-napi",
  "fsevents",
  "sharp",
  "@ant/computer-use-mcp",
  "@ant/computer-use-input",
  "@ant/computer-use-swift",
  "@ant/claude-for-chrome-mcp",
]);
rl.on("line", (line) => {
  let match;
  re.lastIndex = 0;
  while ((match = re.exec(line)) !== null) {
    const fullPkg = match[2];
    // Check if it matches (could be deep import like @ant/foo/bar)
    const base = fullPkg.startsWith("@")
      ? fullPkg.split("/").slice(0, 2).join("/")
      : fullPkg.split("/")[0];
    if (externalPkgs.has(base) || externalPkgs.has(fullPkg)) {
      const names = match[1]
        .split(",")
        .map((n) =>
          n
            .trim()
            .split(/\s+as\s+/)[0]
            .trim(),
        )
        .filter(Boolean);
      if (!m[fullPkg]) m[fullPkg] = new Set();
      names.forEach((n) => m[fullPkg].add(n));
    }
  }
});
rl.on("close", () => {
  for (const [k, v] of Object.entries(m).sort()) {
    console.log(k + ": " + [...v].sort().join(", "));
  }
  if (Object.keys(m).length === 0) console.log("(none found)");
});

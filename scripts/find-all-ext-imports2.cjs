const fs = require("fs");
const content = fs.readFileSync("dist/cli.mjs", "utf8");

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
  "@opentelemetry/exporter-metrics-otlp-grpc",
  "@opentelemetry/exporter-metrics-otlp-http",
  "@opentelemetry/exporter-metrics-otlp-proto",
  "@opentelemetry/exporter-prometheus",
  "@opentelemetry/exporter-logs-otlp-grpc",
  "@opentelemetry/exporter-logs-otlp-http",
  "@opentelemetry/exporter-logs-otlp-proto",
  "@opentelemetry/exporter-trace-otlp-grpc",
  "@opentelemetry/exporter-trace-otlp-http",
  "@opentelemetry/exporter-trace-otlp-proto",
]);

// Multiline: import { X, Y } from "pkg";
const re = /import\s*\{([\s\S]*?)\}\s*from\s*"([^"]+)"/g;
const m = {};
let match;
while ((match = re.exec(content)) !== null) {
  const fullPkg = match[2];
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

for (const [k, v] of Object.entries(m).sort()) {
  console.log(k + ": " + [...v].sort().join(", "));
}
if (Object.keys(m).length === 0) console.log("(none found)");

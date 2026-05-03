// Direct smoke test of the bundled GeminiClient — bypasses the CLI auth/print
// plumbing. Run with the same env vars as the CLI:
//   $env:CLAUDE_CODE_GEMINI_PROJECT_ID="..."
//   $env:CLAUDE_CODE_GEMINI_REGION="global"
//   $env:CLAUDE_CODE_GEMINI_MODEL="gemini-3-pro-preview"
//   node scripts/test-gemini-direct.mjs
//
// This loads the unbundled sources via tsx so the gemini/ subdirectory is
// exercised the same way the CLI loads it.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dir, "..");

const tsxScript = `
import { createGeminiClient } from '${resolve(root, "src/services/api/gemini/index.ts").replace(/\\/g, "/")}'

const model = process.env.CLAUDE_CODE_GEMINI_MODEL || 'gemini-3-pro-preview'
const client = createGeminiClient({
  projectId: process.env.CLAUDE_CODE_GEMINI_PROJECT_ID,
  region: process.env.CLAUDE_CODE_GEMINI_REGION || 'global',
  defaultModel: model,
})

console.error('[test] client created, calling messages.create…')
try {
  const resp = await client.beta.messages.create({
    model,
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Reply with one word: pong' }],
  })
  console.log(JSON.stringify(resp, null, 2))
  console.error('[test] OK')
} catch (e) {
  console.error('[test] ERROR:', e?.message ?? e)
  console.error(e?.stack ?? '')
  process.exit(1)
}
`;

const child = spawn(
  process.execPath,
  ["--import", "tsx", "--input-type=module", "-e", tsxScript],
  {
    stdio: "inherit",
    cwd: root,
    env: process.env,
  },
);
child.on("exit", (code) => process.exit(code ?? 0));

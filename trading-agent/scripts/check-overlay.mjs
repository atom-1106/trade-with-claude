// Read overlay rows directly via pg, bypassing the trading-agent config loader.
import { readFileSync } from "fs";
import { Pool } from "pg";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
const __dir = dirname(fileURLToPath(import.meta.url));
const envPath = join(__dir, "..", ".env");
try {
  const txt = readFileSync(envPath, "utf-8");
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) {
      let v = m[2];
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      )
        v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  }
} catch {}

const pool = new Pool({
  connectionString: process.env.TIMESCALE_URL || process.env.DATABASE_URL,
});
const r = await pool.query(
  `SELECT key, value FROM app_config WHERE key IN (
    'CLAUDE_CODE_CLI_PATH','AGENT_MODE','CLAUDE_CODE_USE_GEMINI',
    'CLAUDE_CODE_MODEL','CLAUDE_CODE_GEMINI_PROJECT_ID',
    'CLAUDE_CODE_GEMINI_REGION','SYMBOLS','VERTEX_PROJECT_ID'
  ) ORDER BY key`,
);
console.log(JSON.stringify(r.rows, null, 2));
await pool.end();

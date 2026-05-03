import { Client } from "pg";
import { readFileSync } from "fs";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
);

const sym = process.argv[2] || "BTC/USD";
const c = new Client({ connectionString: env.TIMESCALE_URL });
await c.connect();
await c.query(
  `INSERT INTO app_config(key,value,updated_at)
   VALUES('SYMBOLS',$1,NOW())
   ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
  [sym],
);
const r = await c.query(`SELECT key,value FROM app_config WHERE key='SYMBOLS'`);
console.log("overlay:", r.rows[0]);
await c.end();

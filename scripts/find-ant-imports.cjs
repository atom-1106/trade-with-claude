const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({
  input: fs.createReadStream("dist/cli.mjs"),
});
const m = {};
rl.on("line", (line) => {
  const re = /import\s*\{([^}]+)\}\s*from\s*"(@ant\/[^"]+)"/g;
  let match;
  while ((match = re.exec(line)) !== null) {
    const pkg = match[2];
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
  for (const [k, v] of Object.entries(m).sort()) {
    console.log(k + ": " + [...v].sort().join(", "));
  }
});

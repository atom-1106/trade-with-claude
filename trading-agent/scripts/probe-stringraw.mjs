const s = String.raw`hello \${world}`;
console.log(JSON.stringify(s));
console.log("contains backslash:", s.includes("\\$"));

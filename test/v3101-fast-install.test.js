const test=require("node:test");const assert=require("node:assert");const fs=require("node:fs");const path=require("node:path");
const s=fs.readFileSync(path.join(__dirname,"..","install.sh"),"utf8");
test("installer defaults skip model download, import later",()=>{
 assert.match(s,/Download model now\? \(No = skip, import later after web opens\)" n/);
 assert.match(s,/Model download skipped/);
 assert.match(s,/background model pull/);
 assert.match(s,/ask_yes_timeout "Prune Docker build cache[^"]*" n 10/);
 assert.doesNotMatch(s,/Prune Docker build cache[^\n]*" y/);
});

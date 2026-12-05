// Печатает отпечаток кода для worker/encyclopedia-codes.ts
// Пример: node scripts/encyclopedia-code-hash.mjs ABCD-1234
import { createHash } from "node:crypto";
for (const raw of process.argv.slice(2)) {
  const code = raw.trim().toUpperCase().replace(/\s+/g, "");
  console.log(`"${createHash("sha256").update("enc-v1:" + code).digest("hex")}", // ${code}`);
}

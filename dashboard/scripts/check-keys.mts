// npm run check-keys - confirms the Groq keys in .env.local load (prints masked keys only, makes no API call).
import { keyCount, maskKey } from "../lib/assistant/keys";
const n = keyCount();
if (!n) {
  console.error("No Groq keys found. Add GROQ_API_KEYS=key1,key2 to dashboard/.env.local (see .env.example).");
  process.exit(1);
}
console.log(`${n} Groq key(s) loaded: ${Array.from({ length: n }, (_, i) => maskKey(i)).join(", ")}`);

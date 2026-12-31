import { base64ToBytes, bytesToBase64, randomBytes, randomSecret } from "../shared/src/codec";
import { decryptBytes, encryptBytes, sha256Hex } from "../shared/src/crypto";
import { MIN_SECRET_LENGTH, type VaultKeyBox } from "../shared/src/protocol";

const encoder = new TextEncoder();

export function passwordProblem(password: string) {
  if ([...password].length < MIN_SECRET_LENGTH) return "passwordShort";
  if (password !== password.trim() || !/[a-z]/i.test(password) || !/[0-9]/.test(password)) return "passwordMix";
  const compact = password.toLowerCase().replace(/[^a-z0-9]/g, "");
  const letters = compact.replace(/[0-9]/g, "");
  const digits = compact.replace(/[a-z]/g, "");
  const runs = ["abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm", "01234567890"];
  const simple = (s:string) => {
    const collapsed = s.replace(/(.)\1+/g, "$1");
    return /^(.{1,4})\1+$/.test(s) || runs.some(r=>r.includes(collapsed) || [...r].reverse().join("").includes(collapsed));
  };
  if (new Set(compact).size < 4 || /^(.{1,12})\1+$/.test(compact) ||
      /^(password|passwd|pass|passw[o0]rd|admin|qwerty|qazwsx|qaz|asdf|letmein|welcome|hello|iloveyou|inkwell|obsidian|test|abc|abcde|abcdef|root|changeme|secret|user|guest|login|dragon|monkey)$/.test(letters) ||
      (simple(letters) && simple(digits)) || (letters.length <= 2 && simple(digits)) ||
      /^(p[a4]ssw[o0]rd|qwerty|admin|abc123|123abc|1q2w3e|q1w2e3|a1b2c3|1a2b3c)/.test(compact)) return "passwordSimple";
  return null;
}

export function generatePassword(): string {
  let value: string;
  do { value = randomSecret(); } while (passwordProblem(value));
  return value;
}

// v1 parameters are fixed. Never let a server-controlled iteration count
// influence a client's workload. HKDF for note data sees a random key.
async function wrappingKey(password: string, salt: Uint8Array) {
  const source = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2", salt: new Uint8Array(salt), iterations:600_000, hash:"SHA-256"},
    source, {name:"AES-GCM",length:256}, false, ["encrypt","decrypt"]);
}

export async function createKeyBox(vaultId: string, password: string, existingSecret?: string) {
  if (!existingSecret && passwordProblem(password)) throw Error("Invalid new password");
  const secret = existingSecret ?? randomSecret();
  const proof = randomSecret();
  const salt = randomBytes(16);
  const wrapped = await encryptBytes(await wrappingKey(password, salt),
    encoder.encode(JSON.stringify({secret, proof})), "inkwell:vault-key:1:" + vaultId);
  const box: VaultKeyBox = {...wrapped, salt:bytesToBase64(salt), guard:await sha256Hex(encoder.encode(proof))};
  return { secret, proof, box };
}

export async function unlockKeyBox(vaultId: string, password: string, box: VaultKeyBox) {
  if (!password || box.v !== 1 || box.salt.length !== 24 || box.iv.length !== 16 || box.ct.length > 4096) throw Error("Invalid key box");
  const salt = base64ToBytes(box.salt);
  if (salt.length !== 16) throw Error("Invalid key box");
  const bytes = await decryptBytes(await wrappingKey(password, salt), box, "inkwell:vault-key:1:" + vaultId);
  const {secret, proof} = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof secret !== "string" || !secret || typeof proof !== "string" ||
      await sha256Hex(encoder.encode(proof)) !== box.guard) throw Error("Invalid key box");
  return { secret: secret as string, proof: proof as string, box };
}

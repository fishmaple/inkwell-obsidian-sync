import type { EncryptionState } from "../shared/src/protocol";
import { deriveKeys, openBytes } from "../shared/src/crypto";
import { unlockKeyBox } from "./keybox";
import type { SyncClient } from "./client";
import { t } from "./i18n";

export type KeyAction = "encrypt" | "unlock" | "decrypt" | "cancel-pending";

export function pendingSetup(state: EncryptionState) {
  return state.encrypted && !state.box && !state.conversion && !state.hasProtectedData;
}

export async function verifyVaultPassword(client: SyncClient, state: EncryptionState, password: string) {
  if (!password) throw Error(t("needSecret"));
  if (state.box) {
    try {
      return await unlockKeyBox(state.id, password, state.box);
    } catch { throw Error(t("passwordWrong")); }
  }
  // Before wrapped keys existed, the authenticated path of an existing
  // encrypted revision is the only available check. Never accept a guess
  // against an empty or entirely plaintext manifest.
  const first = (await client.manifest(state.id)).files.find(f => f.encoding === "e2ee");
  if (!first) throw Error(t("keyUnverifiable"));
  const page = await client.urlList(state.id, { downloads: [first.fileId] });
  const entry = page.downloads.find(item => item.fileId === first.fileId);
  if (!entry || entry.pathCipher.v !== 1 || entry.rev !== first.rev) throw Error(t("planRemoteChanged"));
  const secret = password.trim();
  const keys = await deriveKeys(secret);
  try {
    await openBytes(keys.encKey, entry.pathCipher, "path:" + entry.fileId);
  } catch { throw Error(t("passwordWrong")); }
  return { secret, proof:"", box:null };
}

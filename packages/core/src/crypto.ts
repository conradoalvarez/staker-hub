import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Cifra segredos de terceiros (tokens OAuth, chaves do Woo, CPF) com AES-256-GCM.
 * Formato: v1.<iv base64>.<tag base64>.<dados base64>
 */
const VERSION = "v1";

function loadKey(masterKeyB64: string): Buffer {
  const key = Buffer.from(masterKeyB64, "base64");
  if (key.length !== 32) {
    throw new Error("HUB_MASTER_KEY precisa ter 32 bytes em base64");
  }
  return key;
}

export function encrypt(plain: string, masterKeyB64: string): string {
  const key = loadKey(masterKeyB64);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(".");
}

export function decrypt(payload: string, masterKeyB64: string): string {
  const [version, ivB64, tagB64, dataB64] = payload.split(".");
  if (version !== VERSION || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("Segredo cifrado em formato desconhecido");
  }
  const key = loadKey(masterKeyB64);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

export function encryptJson(value: unknown, masterKeyB64: string): string {
  return encrypt(JSON.stringify(value), masterKeyB64);
}

export function decryptJson<T>(payload: string, masterKeyB64: string): T {
  return JSON.parse(decrypt(payload, masterKeyB64)) as T;
}

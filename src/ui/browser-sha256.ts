export async function browserSha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
 if (crypto.subtle) return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
 // Private HTTP origins have getRandomValues but do not expose SubtleCrypto.
 const { sha256 } = await import('@noble/hashes/sha2.js');
 return sha256(bytes);
}

// The two `node:crypto` functions the control plane uses (workerd serves them under `nodejs_compat`), typed here
// rather than through `@types/node`: synchronous HMAC and SHA-256, for steps that must not await (lib/files.ts).
declare module "node:crypto" {
  interface SyncHash {
    update(data: string | Uint8Array): SyncHash;
    digest(): Uint8Array;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): SyncHash;
  export function createHmac(algorithm: "sha256", key: string | Uint8Array): SyncHash;
}

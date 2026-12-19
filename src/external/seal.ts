import nacl from "tweetnacl";
import blake from "blakejs";

const { blake2bInit, blake2bUpdate, blake2bFinal } = blake;

function sealNonce(epk: Uint8Array, publicKey: Uint8Array): Uint8Array {
  const hash = blake2bInit(nacl.box.nonceLength, false);
  blake2bUpdate(hash, epk);
  blake2bUpdate(hash, publicKey);
  return blake2bFinal(hash);
}

/** GitHub Actions 仓库密钥要求的 libsodium sealed box。 */
export function seal(message: Uint8Array, publicKey: Uint8Array): Uint8Array {
  const ephemeral = nacl.box.keyPair();
  const out = new Uint8Array(message.length + nacl.box.overheadLength + nacl.box.publicKeyLength);
  out.set(ephemeral.publicKey, 0);
  const nonce = sealNonce(ephemeral.publicKey, publicKey);
  const ciphertext = nacl.box(message, nonce, publicKey, ephemeral.secretKey);
  if (!ciphertext) throw new Error("加密 GitHub Actions 密钥失败");
  out.set(ciphertext, nacl.box.publicKeyLength);
  return out;
}

export function sealOpen(ciphertext: Uint8Array, publicKey: Uint8Array, secretKey: Uint8Array): Uint8Array | null {
  const epk = ciphertext.slice(0, nacl.box.publicKeyLength);
  const nonce = sealNonce(epk, publicKey);
  return nacl.box.open(ciphertext.slice(nacl.box.publicKeyLength), nonce, epk, secretKey);
}

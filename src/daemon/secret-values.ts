import sodium from 'libsodium-wrappers';
import { isUtf8 } from 'node:buffer';
import { SECRET_MAX_BYTES } from '../shared/secret-set.ts';

/** Ready before accepting input, so plaintext is never held across initialization awaits. */
export async function createSecretValues() {
  await sodium.ready;
  return new SecretValues();
}

/**
 * Ephemeral, encrypted retention only. No stringify/inspect surface, plaintext getter,
 * disk format, restart import, hash or original value history. The service owns TTL.
 * JS/Wasm/OS memory copies cannot be guaranteed erased.
 */
class SecretValues {
  #key = sodium.crypto_secretbox_keygen();
  #values = new Map<string, { nonce: Uint8Array; ciphertext: Uint8Array }>();
  #closed = false;

  /** Ownership transfer: the supplied bytes are wiped, including on rejection. */
  replace(id: string, input: Uint8Array): void {
    try {
      if (!(input instanceof Uint8Array) || input.buffer instanceof SharedArrayBuffer || this.#closed || input.byteLength > SECRET_MAX_BYTES || !isUtf8(input)) throw new Error();
      if (!this.#values.has(id) && this.#values.size >= 16) throw new Error();
      const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
      const ciphertext = sodium.crypto_secretbox_easy(input, nonce, this.#key);
      this.delete(id);
      this.#values.set(id, { nonce, ciphertext });
    } catch { throw new Error('secret input unavailable, invalid or over capacity'); }
    finally { if (input instanceof Uint8Array) input.fill(0); }
  }

  /** Standard libsodium sealed box, not custom crypto. Plaintext never escapes. */
  seal(id: string, publicKey: string): string {
    let plaintext: Uint8Array | undefined;
    try {
      const value = this.#values.get(id);
      if (this.#closed || !value) throw new Error();
      const key = decodeSecretPublicKey(publicKey);
      plaintext = sodium.crypto_secretbox_open_easy(value.ciphertext, value.nonce, this.#key);
      return sodium.to_base64(sodium.crypto_box_seal(plaintext, key), sodium.base64_variants.ORIGINAL);
    } catch { throw new Error('secret encryption unavailable'); }
    finally { plaintext?.fill(0); }
  }

  delete(id: string): void {
    const value = this.#values.get(id);
    if (value) { value.ciphertext.fill(0); value.nonce.fill(0); this.#values.delete(id); }
  }

  close(): void {
    for (const id of this.#values.keys()) this.delete(id);
    this.#key.fill(0);
    this.#closed = true;
  }
}

export function decodeSecretPublicKey(value: unknown): Uint8Array {
  try {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error();
    const key = sodium.from_base64(value, sodium.base64_variants.ORIGINAL);
    if (key.length !== sodium.crypto_box_PUBLICKEYBYTES || sodium.to_base64(key, sodium.base64_variants.ORIGINAL) !== value) throw new Error();
    // Reject small-order / invalid recipient keys using libsodium's own validation.
    sodium.crypto_box_seal(new Uint8Array(), key);
    return key;
  } catch { throw new Error('invalid secret public key'); }
}

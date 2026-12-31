/**
 * base58btc, read with a limit. Reading it takes quadratic time, so every
 * caller says how many bytes the value can have. `@scure/base` 2.4 and later read
 * at most 4,096 characters, and an ML-DSA-87 signature has up to 6,319.
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DIGITS = new Map([...ALPHABET].map((c, i) => [c, i]));

/** The most characters that `bytes` bytes have in base58. */
export const base58Length = (bytes: number): number =>
  Math.ceil((bytes * Math.log(256)) / Math.log(58));

/**
 * The bytes of `text`, base58btc without a multibase prefix.
 *
 * @throws Error for a character that is not base58, and for a text longer than
 * `maxBytes` bytes can be
 */
export function decodeBase58(text: string, maxBytes: number): Uint8Array {
  if (text.length > base58Length(maxBytes))
    throw new Error("the base58 value is too long");
  // The number, in limbs of 16 bits, the lowest first. Five digits at a time.
  const limbs: number[] = [];
  for (let at = 0; at < text.length; at += 5) {
    const group = text.slice(at, at + 5);
    let carry = 0;
    for (const c of group) {
      const digit = DIGITS.get(c);
      if (digit === undefined) throw new Error("not a base58 character");
      carry = carry * 58 + digit;
    }
    const factor = 58 ** group.length;
    for (let i = 0; i < limbs.length; i++) {
      const v = limbs[i]! * factor + carry;
      limbs[i] = v % 65536;
      carry = Math.floor(v / 65536);
    }
    for (; carry > 0; carry = Math.floor(carry / 65536))
      limbs.push(carry % 65536);
  }
  const number = limbs.reverse().flatMap((l) => [l >> 8, l & 255]);
  if (number[0] === 0) number.shift();
  const zeros = text.length - text.replace(/^1+/, "").length;
  return new Uint8Array([...new Array<number>(zeros).fill(0), ...number]);
}

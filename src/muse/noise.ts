// Muse との暗号化（Noise_XX_25519_AESGCM_SHA256 の始める側）。
// 手順は Muse Gadget SDK（Apache-2.0）の linux/src/musegadget/noise/noise_xx.py に合わせる。
type Bytes = Uint8Array<ArrayBuffer>;
const NONE: Bytes = new Uint8Array();
const KEY = 32;
const SEALED_KEY = KEY + 16;

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const sha256 = async (data: Bytes): Promise<Bytes> => new Uint8Array(await crypto.subtle.digest("SHA-256", data));

/** 片方向の暗号。1通ごとに番号を1つ進める。 */
export class Cipher {
  private n = 0;
  private constructor(private key: CryptoKey) {}
  static async create(key: Bytes) {
    return new Cipher(await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]));
  }
  private params(ad: Bytes) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(this.n++));
    return { name: "AES-GCM", iv, additionalData: ad };
  }
  async seal(data: Uint8Array, ad = NONE): Promise<Bytes> {
    return new Uint8Array(await crypto.subtle.encrypt(this.params(ad), this.key, concat(data)));
  }
  async open(data: Uint8Array, ad = NONE): Promise<Bytes> {
    return new Uint8Array(await crypto.subtle.decrypt(this.params(ad), this.key, concat(data)));
  }
}

/** 握手の途中の状態（Noise の SymmetricState）。 */
export class Handshake {
  private chain: Bytes;
  private hash: Bytes;
  private cipher?: Cipher;
  private constructor(name: Bytes) {
    this.chain = this.hash = name;
  }
  static async create() {
    const name = new Uint8Array(KEY);
    name.set(new TextEncoder().encode("Noise_XX_25519_AESGCM_SHA256"));
    const h = new Handshake(name);
    await h.mixHash(NONE); // prologue は空
    return h;
  }
  async mixHash(data: Uint8Array) {
    this.hash = await sha256(concat(this.hash, data));
  }
  private async derive(secret: Bytes): Promise<[Bytes, Bytes]> {
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: this.chain, info: NONE }, key, 512));
    return [bits.slice(0, KEY), bits.slice(KEY)];
  }
  async mixKey(mine: CryptoKeyPair, theirs: Bytes) {
    const pub = await crypto.subtle.importKey("raw", theirs, { name: "X25519" }, false, []);
    // workers-types は引数名を $public としているが、実際の API は public
    const shared = await crypto.subtle.deriveBits({ name: "X25519", public: pub } as unknown as SubtleCryptoDeriveKeyAlgorithm, mine.privateKey, 256);
    const [chain, key] = await this.derive(new Uint8Array(shared));
    this.chain = chain;
    this.cipher = await Cipher.create(key);
  }
  async seal(data: Bytes): Promise<Bytes> {
    const out = this.cipher ? await this.cipher.seal(data, this.hash) : data;
    await this.mixHash(out);
    return out;
  }
  async open(data: Bytes): Promise<Bytes> {
    const out = this.cipher ? await this.cipher.open(data, this.hash) : data;
    await this.mixHash(data);
    return out;
  }
  /** [始めた側から送る暗号, 受けた側から送る暗号] */
  async split(): Promise<[Cipher, Cipher]> {
    const [a, b] = await this.derive(NONE);
    return [await Cipher.create(a), await Cipher.create(b)];
  }
}

export async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  return { pair, pub: new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer) };
}

/** 握手して、送る暗号と受ける暗号を返す。 */
export async function connectNoise(send: (data: Bytes) => void, receive: () => Promise<Bytes>): Promise<{ tx: Cipher; rx: Cipher }> {
  const h = await Handshake.create();
  const e = await keyPair();
  await h.mixHash(e.pub);
  await h.seal(NONE);
  send(e.pub);

  const reply = await receive();
  if (reply.length < KEY + SEALED_KEY + 16) throw new Error("Muse sent a short handshake");
  const re = reply.slice(0, KEY);
  await h.mixHash(re);
  await h.mixKey(e.pair, re);
  const rs = await h.open(reply.slice(KEY, KEY + SEALED_KEY));
  await h.mixKey(e.pair, rs);
  await h.open(reply.slice(KEY + SEALED_KEY));

  const s = await keyPair();
  const sealedKey = await h.seal(s.pub);
  await h.mixKey(s.pair, re);
  send(concat(sealedKey, await h.seal(NONE)));
  const [tx, rx] = await h.split();
  return { tx, rx };
}

// PICO PAINT の QR コードを組み立てて絵に戻す処理 (ブラウザと Node のテストで共用)。
//
// QR コード 1 枚の文字列: <受信ページの URL>#<base64url (パディングなし)>
// base64url を戻したバイト列:
//   [0] 形式 (1 か 2)  [1] 何枚目 (0 から)  [2] 全部で何枚  [3..4] ID (圧縮データ全体の CRC-16)
//   [5..] 圧縮データの一部
// 全部の断片を順につなぐと raw deflate (固定ハフマン) のデータになる。展開すると:
//   形式 2 (16 色): [幅 上位, 幅 下位, 高さ 上位, 高さ 下位] + 16 色 (各 2 バイト、上位から。メガドライブの
//                   色の形式 0000BBB0GGG0RRR0) + 1 行ずつの 4bpp (上位 4 ビットが左の点、値は色の番号)
//   形式 1 (白黒、最初の版): [幅, 高さ] + 1 行ずつの 1bpp (bit7 が左、1 が黒)

(function (root) {
  "use strict";

  const FORMATS = [1, 2];
  const HEADER = 5;
  const PALETTE_BYTES = 16 * 2;
  // 細工した URL で大きなデータを展開させられないように、絵の大きさに上限を設ける
  // (PICO PAINT の絵は 320 x 224)
  const MAX_W = 320;
  const MAX_H = 224;
  const MAX_OUT = 4 + PALETTE_BYTES + (MAX_W >> 1) * MAX_H;
  const MAX_TEXT = 4096; // QR コード 1 枚の文字数の上限 (バージョン 40 でも 2953 バイト)

  function b64urlDecode(s) {
    const tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const out = [];
    let acc = 0;
    let bits = 0;
    for (const ch of s) {
      const v = tbl.indexOf(ch);
      if (v < 0) throw new Error("base64url の文字ではない: " + ch);
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((acc >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  // CRC-16/CCITT (初期値 0xFFFF)。PICO 側の SHARE_crc16 と同じ
  function crc16(data) {
    let crc = 0xffff;
    for (const b of data) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }

  // QR コードの文字列 (URL 全体か # の後ろだけ) -> 断片。形式が違えば例外
  function parseFrame(text) {
    if (text.length > MAX_TEXT) throw new Error("長すぎる");
    const i = text.indexOf("#");
    const raw = b64urlDecode(i >= 0 ? text.slice(i + 1) : text);
    if (raw.length < HEADER) throw new Error("短すぎる");
    if (!FORMATS.includes(raw[0])) throw new Error("知らない形式: " + raw[0]);
    const index = raw[1];
    const count = raw[2];
    if (count === 0 || index >= count) throw new Error("番号がおかしい");
    return { format: raw[0], index, count, id: (raw[3] << 8) | raw[4], data: raw.slice(HEADER) };
  }

  // raw deflate の展開。PICO が出すのは固定ハフマンだけだが、無圧縮ブロックも読める
  function inflateRaw(src) {
    let pos = 0;
    let bitBuf = 0;
    let bitCnt = 0;
    const out = [];

    function put(v) {
      if (out.length >= MAX_OUT) throw new Error("展開したデータが大きすぎる");
      out.push(v);
    }

    function bits(n) {
      while (bitCnt < n) {
        if (pos >= src.length) throw new Error("データが途中で終わっている");
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      const v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return v;
    }
    // ハフマン符号は上位ビットから入っている
    function code(n) {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 1) | bits(1);
      return v;
    }
    function litLen() {
      let c = code(7);
      if (c <= 0x17) return c + 256; // 256-279
      c = (c << 1) | bits(1);
      if (c >= 0x30 && c <= 0xbf) return c - 0x30; // 0-143
      if (c >= 0xc0 && c <= 0xc7) return c - 0xc0 + 280; // 280-287
      c = (c << 1) | bits(1);
      return c - 0x190 + 144; // 144-255
    }
    const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

    let last = 0;
    while (!last) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitBuf = 0;
        bitCnt = 0;
        if (pos + 4 > src.length) throw new Error("データが途中で終わっている");
        const len = src[pos] | (src[pos + 1] << 8);
        pos += 4;
        if (pos + len > src.length) throw new Error("データが途中で終わっている");
        for (let i = 0; i < len; i++) put(src[pos++]);
      } else if (type === 1) {
        for (;;) {
          const sym = litLen();
          if (sym < 256) put(sym);
          else if (sym === 256) break;
          else {
            const li = sym - 257;
            if (li > 28) throw new Error("長さの記号がおかしい");
            const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
            const di = code(5);
            if (di > 29) throw new Error("距離の記号がおかしい");
            const dist = DIST_BASE[di] + bits(DIST_EXTRA[di]);
            if (dist > out.length) throw new Error("距離が前のデータを越えている");
            for (let i = 0; i < len; i++) put(out[out.length - dist]);
          }
        }
      } else {
        throw new Error("このブロックの形式には対応していない: " + type);
      }
    }
    return new Uint8Array(out);
  }

  // メガドライブの色 (0000BBB0GGG0RRR0) -> [r, g, b] (0-255)
  function vdpColor(c) {
    const v = (n) => Math.round((((c >> n) & 0xe) >> 1) * 255 / 7);
    return [v(0), v(4), v(8)];
  }

  // 断片の集まり ({index: Uint8Array}) -> 絵
  // {format, width, height, compressed, pixel(x, y) -> [r, g, b]}
  // 形式 1 は {stride, rows} (1bpp)、形式 2 は {stride, rows (4bpp), palette} も持つ
  function assemble(parts, count, id, format) {
    format = format || 1;
    const chunks = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      if (!parts[i]) throw new Error((i + 1) + " 枚目がない");
      chunks.push(parts[i]);
      total += parts[i].length;
    }
    const comp = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      comp.set(c, o);
      o += c.length;
    }
    if (crc16(comp) !== id) throw new Error("CRC が合わない (別の絵の QR コードが混ざっている?)");
    const data = inflateRaw(comp);
    if (data.length < 4) throw new Error("大きさが合わない");
    const width = (data[0] << 8) | data[1];
    const height = (data[2] << 8) | data[3];
    if (width === 0 || height === 0 || width > MAX_W || height > MAX_H) throw new Error("絵の大きさがおかしい");
    if (format === 1) {
      const stride = (width + 7) >> 3;
      if (data.length !== 4 + stride * height) throw new Error("大きさが合わない");
      const rows = data.subarray(4);
      const pixel = (x, y) => ((rows[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1 ? [0, 0, 0] : [255, 255, 255]);
      return { format, width, height, stride, rows, compressed: total, pixel };
    }
    const stride = (width + 1) >> 1;
    if (data.length !== 4 + PALETTE_BYTES + stride * height) throw new Error("大きさが合わない");
    const palette = [];
    for (let i = 0; i < 16; i++) palette.push(vdpColor((data[4 + i * 2] << 8) | data[5 + i * 2]));
    const rows = data.subarray(4 + PALETTE_BYTES);
    const index = (x, y) => (x & 1 ? rows[y * stride + (x >> 1)] & 15 : rows[y * stride + (x >> 1)] >> 4);
    const pixel = (x, y) => palette[index(x, y)];
    return { format, width, height, stride, rows, palette, compressed: total, pixel, index };
  }

  // # の後ろの文字列の集まり ({index: 文字列}) から組み立てる (受信ページが貯めている形)
  function assembleFragments(frags, count, id) {
    const parts = {};
    let format = 0;
    for (const i in frags) {
      const f = parseFrame(frags[i]);
      if (format && f.format !== format) throw new Error("形式の違う QR コードが混ざっている");
      format = f.format;
      parts[i] = f.data;
    }
    return assemble(parts, count, id, format);
  }

  const api = { b64urlDecode, crc16, parseFrame, inflateRaw, assemble, assembleFragments, vdpColor };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PicoPaint = api;
})(typeof self !== "undefined" ? self : this);

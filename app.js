// PICOPAINT RECEIVER (受信ページ)。
// QR コードの読み方は 2 通り:
//   - このページの「カメラで受信」(https のときだけ)。PICO が 2 秒ごとに切り替えるコードを続けて読む
//   - iPhone の「カメラ」アプリ。読むたびに Safari でこのページが開くので、断片を localStorage に貯める
// 絵のデータは URL の # の後ろにあり、サーバーには送られない。組み立てもこの端末の中だけで行う。
"use strict";

const KEY_PREFIX = "picopaint/";
const KEEP_MS = 24 * 60 * 60 * 1000; // 1 日たった分は消す
const MAX_ENTRIES = 20; // 貯めておく絵の数の上限

// QR コードを読むライブラリ。CDN のファイルが書き換えられていたら、SRI のハッシュが合わず読み込まれない
const JSQR_URL = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js";
const JSQR_SRI = "sha256-vEDIoVGWI2sjFNsIVvcsoLSZgM1UE7jIUqc0n1/uCFk=";

const SCAN_INTERVAL_MS = 60; // 1 回読んでから次に読むまでの間

const $ = (id) => document.getElementById(id);
let current = null; // { id, count, parts: {index: base64url}, time }
let scale = 2;
let scanning = false;
let stream = null;

/* ---- 受け取った断片の保存 ---- */

function load(id) {
  try {
    const e = JSON.parse(localStorage.getItem(KEY_PREFIX + id));
    return e && typeof e === "object" && e.parts ? e : null;
  } catch (err) {
    return null;
  }
}

function save(entry) {
  entry.time = Date.now();
  try {
    localStorage.setItem(KEY_PREFIX + entry.id, JSON.stringify(entry));
    localStorage.setItem(KEY_PREFIX + "last", String(entry.id));
  } catch (err) {
    // 容量がいっぱいでも、開いている間は current で組み立てられる
  }
}

// 古い分と、上限を超えた分を消す
function prune() {
  const entries = [];
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(KEY_PREFIX) || k === KEY_PREFIX + "last") continue;
    let e = null;
    try {
      e = JSON.parse(localStorage.getItem(k));
    } catch (err) {
      // 壊れている
    }
    if (!e || typeof e.time !== "number" || Date.now() - e.time > KEEP_MS) localStorage.removeItem(k);
    else entries.push({ k, time: e.time });
  }
  entries.sort((a, b) => b.time - a.time);
  for (const e of entries.slice(MAX_ENTRIES)) localStorage.removeItem(e.k);
}

// QR コードの文字列を 1 つ受け取る。新しい断片なら true。PICOPAINT のものでなければ例外
function addText(text) {
  const f = PicoPaint.parseFrame(text);
  const frag = text.slice(text.indexOf("#") + 1);
  let entry = current && current.id === f.id ? current : load(f.id);
  if (!entry || entry.count !== f.count) entry = { id: f.id, count: f.count, parts: {} };
  const isNew = !(f.index in entry.parts);
  entry.parts[f.index] = frag;
  save(entry);
  current = entry;
  return isNew;
}

function haveAll() {
  return current && Object.keys(current.parts).length === current.count;
}

/* ---- 表示 ---- */

function setStatus(text, isError) {
  $("status").textContent = text;
  $("status").className = isError ? "error" : "";
}

function render() {
  $("scanStart").textContent = haveAll() ? "次の絵を受信" : "カメラで受信";
  const boxes = $("boxes");
  boxes.replaceChildren();
  if (!current) return;
  const have = Object.keys(current.parts).length;
  if (current.count > 1) {
    for (let i = 0; i < current.count; i++) {
      const s = document.createElement("span");
      s.textContent = String(i + 1);
      if (i in current.parts) s.className = "have";
      boxes.appendChild(s);
    }
  }
  $("count").textContent = `${have} / ${current.count}`;
  $("forget").classList.remove("hidden");
  if (have < current.count) {
    const missing = [];
    for (let i = 0; i < current.count && missing.length < 8; i++) if (!(i in current.parts)) missing.push(i + 1);
    const more = missing.length < current.count - have ? " ..." : "";
    // ページの中で読み取っている間は、カメラの映像の上の枚数と番号の箱だけで足りる
    if (scanning) setStatus("");
    else setStatus(`${current.count} 枚のうち ${have} 枚を受け取りました。まだ: ${missing.join(", ")}${more}。` +
      "PICO の L / R で次の QR コードを出して、受信してください。");
    $("result").classList.add("hidden");
    return;
  }
  let pic;
  try {
    pic = PicoPaint.assembleFragments(current.parts, current.count, current.id);
  } catch (e) {
    setStatus("絵に戻せませんでした: " + e.message, true);
    return;
  }
  setStatus(`${pic.width} x ${pic.height}, ${pic.compressed}bytes`);
  showPicture(pic);
}

function showPicture(pic) {
  const c = document.createElement("canvas");
  c.width = pic.width * scale;
  c.height = pic.height * scale;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(c.width, c.height);
  const d = img.data;
  for (let y = 0; y < c.height; y++) {
    const row = Math.floor(y / scale) * pic.stride;
    for (let x = 0; x < c.width; x++) {
      const px = Math.floor(x / scale);
      const ink = (pic.rows[row + (px >> 3)] >> (7 - (px & 7))) & 1;
      const o = (y * c.width + x) * 4;
      const v = ink ? 0 : 255;
      d[o] = d[o + 1] = d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  $("picture").src = c.toDataURL("image/png");
  $("result").classList.remove("hidden");
  $("scale").textContent = `画像サイズ${scale}倍`;

  // 共有ボタンは https のときだけ使える
  $("share").classList.add("hidden");
  if (navigator.canShare) {
    c.toBlob((blob) => {
      const file = new File([blob], "picopaint.png", { type: "image/png" });
      if (!navigator.canShare({ files: [file] })) return;
      const btn = $("share");
      btn.classList.remove("hidden");
      btn.onclick = () => navigator.share({ files: [file] }).catch(() => {});
    });
  }
}

function forget() {
  if (current) localStorage.removeItem(KEY_PREFIX + current.id);
  localStorage.removeItem(KEY_PREFIX + "last");
  current = null;
  history.replaceState(null, "", location.pathname);
  $("result").classList.add("hidden");
  $("forget").classList.add("hidden");
  render();
}

$("scale").onclick = () => {
  scale = scale === 1 ? 2 : scale === 2 ? 4 : 1;
  render();
};

$("forget").onclick = () => {
  forget();
  setStatus("PICO で赤ボタンを押して QR コードを出してください。");
};

/* ---- ページの中での読み取り ---- */

function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = JSQR_URL;
    s.integrity = JSQR_SRI;
    s.crossOrigin = "anonymous";
    s.onload = resolve;
    s.onerror = () => reject(new Error("QR コードを読むライブラリを読み込めません (インターネットにつながっていますか?)"));
    document.head.appendChild(s);
  });
}

function showScanning(on) {
  $("scanStart").classList.toggle("hidden", on);
  $("camera").classList.toggle("hidden", !on);
  $("scanStop").classList.toggle("hidden", !on);
}

function stopScanner() {
  scanning = false;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $("video").srcObject = null;
  showScanning(false);
}

async function startScanner() {
  // 絵がそろっていれば、次の絵を読むために消す
  if (haveAll()) forget();
  const video = $("video");
  try {
    await loadJsQR();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (e) {
    setStatus("カメラを使えません: " + e.message, true);
    return;
  }
  video.srcObject = stream;
  scanning = true;
  showScanning(true);
  $("count").textContent = current ? `${Object.keys(current.parts).length} / ${current.count}` : "0 / ?";
  setStatus("テレビの QR コードにカメラを向けてください。");
  try {
    await video.play();
  } catch (e) {
    // autoplay で再生されていれば問題ない
  }
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d", { willReadFrequently: true });
  let lastText = "";
  const tick = () => {
    if (!scanning) return;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      c.width = video.videoWidth;
      c.height = video.videoHeight;
      ctx.drawImage(video, 0, 0);
      const code = jsQR(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: "dontInvert" });
      if (code && code.data !== lastText) {
        lastText = code.data;
        let isNew = false;
        try {
          isNew = addText(code.data);
        } catch (e) {
          // PICOPAINT 以外の QR コードは無視する
        }
        if (isNew) {
          render();
          if (haveAll()) {
            stopScanner();
            return;
          }
        }
      }
    }
    setTimeout(tick, SCAN_INTERVAL_MS);
  };
  tick();
}

// ほかのサイトの中に埋め込まれたときは、カメラを使わせない
const framed = window.top !== window.self;
if (!framed && window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
  $("scanner").classList.remove("hidden");
  $("scanStart").onclick = startScanner;
  $("scanStop").onclick = stopScanner;
}

/* ---- カメラアプリで読んだ QR コード (URL の # の後ろ) ---- */

window.addEventListener("hashchange", () => {
  try {
    addText(location.hash);
    render();
  } catch (e) {
    setStatus("この QR コードは読めませんでした: " + e.message, true);
  }
});

prune();
if (location.hash.length > 1) {
  try {
    addText(location.hash);
  } catch (e) {
    setStatus("この QR コードは読めませんでした: " + e.message, true);
  }
}
if (!current) {
  const last = localStorage.getItem(KEY_PREFIX + "last");
  if (last) current = load(last);
}
render();

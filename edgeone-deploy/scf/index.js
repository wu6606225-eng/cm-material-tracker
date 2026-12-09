"use strict";
/* 电子贺卡完整版 · 保存 + 验码接口（腾讯云 SCF + COS，广州地域）
   部署方式见同目录 DEPLOY.md。全部配置走环境变量，这里不写任何密钥、桶名、域名。
   流程：DIY 页先 POST {action:"verify", code} 验码，通过才显示表单；
   点生成再 POST {action:"save", code, config, photos} -> 照片存 COS，配置存 cards/<id>.json -> 返回 {id, url}。
   兑换码规则见下面 CODE_* 常量和 DEPLOY.md：一单一码，7 天有效（从第一次验码成功起算），一码最多生成 3 张卡；
   成品卡本身不设过期，二维码长期有效。 */
const crypto = require("crypto");
const COS = require("cos-nodejs-sdk-v5");

const MAX_PHOTOS = 4;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;   // 单张照片解码后不超过 2MB
const MAX_BODY_BYTES = 8 * 1024 * 1024;    // 整个请求不超过 8MB
const ID_LEN = 8;
/* 兑换码：8 位随机字母数字，去掉容易混淆的 0/O/1/I/l；存在 COS 根目录 codes.json，
   格式 {code: {firstUseAt: <毫秒时间戳|null>, savesUsed: <次数>, maxSaves: 3}} */
const CODE_LEN = 8;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
const CODE_TTL_MS = 7 * 24 * 3600 * 1000;   // 7 天，从第一次验码成功那一刻起算
const CODE_MAX_SAVES = 3;
const CODES_KEY = "codes.json";
/* 轻柔钢琴旋律：与音乐盒同一套内置 WebAudio 音色，只换旋律（与离线 DIY 定制器里的是同一段） */
const PIANO = [["C5",.75],["E5",.75],["G5",1],["E5",.75],["D5",.75],["F5",1],["E5",.75],["C5",.75],["D5",1],["B4",.75],["D5",.75],["G5",1],["E5",.75],["C5",.75],["D5",1],["G4",1.5],["A4",.75],["C5",.75],["E5",1],["D5",.75]];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Content-Type": "application/json; charset=utf-8"
  };
}
function reply(statusCode, obj) {
  return { isBase64Encoded: false, statusCode: statusCode, headers: corsHeaders(), body: JSON.stringify(obj) };
}

/* ---- 兑换码：COS 根目录 codes.json，读-改-写回（低并发场景，竞态可接受，见 DEPLOY.md） ---- */
async function loadCodes(cos, bucket, region) {
  try {
    const r = await cos.getObject({ Bucket: bucket, Region: region, Key: CODES_KEY });
    const raw = Buffer.isBuffer(r.Body) ? r.Body.toString("utf8") : String(r.Body || "");
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("codes.json 格式不对");
    return obj;
  } catch (e) {
    if (e && (e.statusCode === 404 || e.code === "NoSuchKey" || /NoSuchKey/.test(String(e.message || "")))) return null; // 兑换码表还没上传
    throw e;
  }
}
async function saveCodes(cos, bucket, region, codes) {
  await cos.putObject({
    Bucket: bucket, Region: region, Key: CODES_KEY,
    Body: Buffer.from(JSON.stringify(codes), "utf8"), ContentType: "application/json"
  });
}
const CODE_ERRORS = {
  no_code: "请先输入兑换码",
  not_found: "兑换码不对，请检查一下",
  expired: "这个兑换码已经过期了（7 天有效期过了），请找卖家要一个新码",
  used_up: "这个兑换码已经做满 3 张卡了，请找卖家要一个新码",
  no_codes_file: "服务器还没准备好（兑换码表还没上传）"
};
/* 纯检查，不写回。返回 {ok:true, entry, remaining, expiresAt} 或 {ok:false, reason} */
function checkCodeEntry(codes, code, now) {
  if (typeof code !== "string" || code.length !== CODE_LEN || /[^A-Za-z0-9]/.test(code)) return { ok: false, reason: "not_found" };
  const entry = codes[code];
  if (!entry || typeof entry !== "object") return { ok: false, reason: "not_found" };
  const maxSaves = entry.maxSaves || CODE_MAX_SAVES;
  if (entry.firstUseAt && now - entry.firstUseAt > CODE_TTL_MS) return { ok: false, reason: "expired" };
  if ((entry.savesUsed || 0) >= maxSaves) return { ok: false, reason: "used_up" };
  return {
    ok: true, entry: entry,
    remaining: maxSaves - (entry.savesUsed || 0),
    expiresAt: (entry.firstUseAt || now) + CODE_TTL_MS
  };
}

function randomCode(len) {
  let s = "";
  const buf = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) s += CODE_CHARS[buf[i] % CODE_CHARS.length];
  return s;
}
function newId() {
  return randomCode(ID_LEN);
}
function isHexColor(s) { return typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s); }
function isNonEmptyStr(s, max) { return typeof s === "string" && s.trim().length > 0 && s.length <= max; }

function validate(body) {
  if (!body || typeof body !== "object") throw { status: 400, message: "请求不是 JSON 对象" };
  const config = body.config, photos = body.photos;
  if (!config || typeof config !== "object") throw { status: 400, message: "缺少 config" };
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS) throw { status: 400, message: "照片最多 4 张" };
  if (!isNonEmptyStr(config.toName, 20)) throw { status: 400, message: "收卡人名字不对" };
  if (!isNonEmptyStr(config.fromName, 20)) throw { status: 400, message: "你的名字不对" };
  if (!Array.isArray(config.letter) || !config.letter.length || config.letter.length > 10 ||
      config.letter.some(function(p){ return typeof p !== "string" || !p.trim() || p.length > 500; }))
    throw { status: 400, message: "祝福语不对" };
  if (config.music !== "birthday" && config.music !== "piano") throw { status: 400, message: "音乐选项不对" };
  const c = config.colors;
  if (!c || !isHexColor(c.night1) || !isHexColor(c.night2) || !isHexColor(c.rose) || !isHexColor(c.gold) || !isHexColor(c.cream))
    throw { status: 400, message: "配色不对" };
  if (config.coverLine !== undefined && typeof config.coverLine !== "string") throw { status: 400, message: "封面语不对" };
  if (config.voiceCaption !== undefined && typeof config.voiceCaption !== "string") throw { status: 400, message: "录音文案不对" };
  const seen = [];
  photos.forEach(function(p, i) {
    if (!p || typeof p !== "object") throw { status: 400, message: "第 " + (i + 1) + " 张照片不对" };
    if (typeof p.dataUrl !== "string") throw { status: 400, message: "第 " + (i + 1) + " 张照片没有数据" };
    const m = p.dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw { status: 400, message: "第 " + (i + 1) + " 张照片格式不对" };
    const buf = Buffer.from(m[2], "base64");
    if (buf.length === 0 || buf.length > MAX_PHOTO_BYTES) throw { status: 400, message: "第 " + (i + 1) + " 张照片太大了" };
    if (p.caption !== undefined && typeof p.caption !== "string") throw { status: 400, message: "第 " + (i + 1) + " 张照片说明不对" };
    seen.push({ ext: m[1] === "jpeg" ? "jpg" : m[1], buf: buf, caption: (p.caption || "").slice(0, 30) });
  });
  return { config: config, photos: seen };
}

exports.main_handler = async (event) => {
  try {
    if (event.httpMethod === "OPTIONS") return reply(200, {});
    if (event.httpMethod !== "POST") return reply(405, { error: "只支持 POST" });
    const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : (event.body || "");
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return reply(413, { error: "请求太大了" });
    let body;
    try { body = JSON.parse(raw); } catch (e) { return reply(400, { error: "请求不是合法 JSON" }); }
    const action = body.action || "save";

    const bucket = process.env.COS_BUCKET, region = process.env.COS_REGION;
    const secretId = process.env.COS_SECRETID, secretKey = process.env.COS_SECRETKEY;
    const edgeone = process.env.EDGEONE_DOMAIN || "__EDGEONE_DOMAIN__";
    if (!bucket || !region || !secretId || !secretKey) return reply(500, { error: "服务器没配好（缺少存储配置）" });
    const cos = new COS({ SecretId: secretId, SecretKey: secretKey });

    /* ---- 验码：DIY 页打开时先调这个，通过了才显示表单 ---- */
    if (action === "verify") {
      const code = body.code;
      if (typeof code !== "string" || !code.trim()) return reply(403, { error: CODE_ERRORS.no_code, reason: "no_code" });
      let codes;
      try { codes = await loadCodes(cos, bucket, region); } catch (e) { console.error(e); return reply(500, { error: "服务器没配好（兑换码表读不出来）" }); }
      if (codes === null) return reply(500, { error: CODE_ERRORS.no_codes_file, reason: "no_codes_file" });
      const chk = checkCodeEntry(codes, code.trim(), Date.now());
      if (!chk.ok) return reply(403, { error: CODE_ERRORS[chk.reason], reason: chk.reason });
      /* 第一次验码成功，从这一刻起算 7 天 */
      if (!chk.entry.firstUseAt) {
        chk.entry.firstUseAt = Date.now();
        chk.expiresAt = chk.entry.firstUseAt + CODE_TTL_MS;
        try { await saveCodes(cos, bucket, region, codes); } catch (e) { console.error(e); return reply(500, { error: "保存失败，请再试一次" }); }
      }
      return reply(200, { ok: true, remaining: chk.remaining, expiresAt: chk.expiresAt });
    }

    /* ---- 保存：生成一张卡。保存前再验一次码，成功后 savesUsed + 1 才计次 ---- */
    if (typeof body.code !== "string" || !body.code.trim()) return reply(403, { error: CODE_ERRORS.no_code, reason: "no_code" });
    let v;
    try { v = validate(body); } catch (e) { return reply(e.status || 400, { error: e.message || "请求不对" }); }
    let codes;
    try { codes = await loadCodes(cos, bucket, region); } catch (e) { console.error(e); return reply(500, { error: "服务器没配好（兑换码表读不出来）" }); }
    if (codes === null) return reply(500, { error: CODE_ERRORS.no_codes_file, reason: "no_codes_file" });
    const code = body.code.trim();
    const chk = checkCodeEntry(codes, code, Date.now());
    if (!chk.ok) return reply(403, { error: CODE_ERRORS[chk.reason], reason: chk.reason });
    if (!chk.entry.firstUseAt) chk.entry.firstUseAt = Date.now(); // 没验过码就直接调保存，也从这次起算 7 天
    const maxSaves = chk.entry.maxSaves || CODE_MAX_SAVES;

    const id = newId();
    const cosBase = (process.env.COS_PUBLIC_URL || ("https://" + bucket + ".cos." + region + ".myqcloud.com")).replace(/\/$/, "");

    const uploaded = [];
    for (let i = 0; i < v.photos.length; i++) {
      const ph = v.photos[i];
      const key = "cards/" + id + "/photo-" + i + "." + ph.ext;
      await cos.putObject({
        Bucket: bucket, Region: region, Key: key, Body: ph.buf,
        ContentType: ph.ext === "jpg" ? "image/jpeg" : ("image/" + ph.ext)
      });
      uploaded.push({ src: cosBase + "/" + key, caption: ph.caption });
    }

    const finalConfig = {
      toName: v.config.toName.trim(),
      fromName: v.config.fromName.trim(),
      coverLine: (v.config.coverLine || "今晚的星星和烛光，都为你亮着").slice(0, 100),
      letter: v.config.letter.map(function(p){ return p.trim(); }),
      photos: uploaded,
      music: v.config.music,
      colors: v.config.colors,
      voiceUrl: "",
      voiceCaption: (v.config.voiceCaption || "").slice(0, 100),
      bgmUrl: ""
    };
    if (v.config.music === "piano") finalConfig.melody = PIANO;

    await cos.putObject({
      Bucket: bucket, Region: region, Key: "cards/" + id + ".json",
      Body: Buffer.from(JSON.stringify(finalConfig), "utf8"),
      ContentType: "application/json"
    });

    /* 保存成功才计一次 */
    chk.entry.savesUsed = (chk.entry.savesUsed || 0) + 1;
    try { await saveCodes(cos, bucket, region, codes); } catch (e) { console.error(e); /* 卡已存好，只记数失败不影响返回 */ }

    return reply(200, {
      id: id,
      url: edgeone.replace(/\/$/, "") + "/card.html?id=" + id,
      remainingSaves: Math.max(0, maxSaves - chk.entry.savesUsed)
    });
  } catch (err) {
    console.error(err);
    return reply(500, { error: "保存失败，请再试一次" });
  }
};

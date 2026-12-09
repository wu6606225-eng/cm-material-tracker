#!/usr/bin/env node
"use strict";
/* 电子贺卡 · 兑换码生成工具
   用法：node tools/make-codes.js [数量] [输出目录] [已有的 codes.json（可选，用于追加）]
   例子：node tools/make-codes.js 50
         node tools/make-codes.js 50 ./codes-out
         node tools/make-codes.js 20 ./codes-out2 ./codes-old.json
   不用腾讯云凭证、不联网。输出两份文件：
   - codes.json：上传到 COS 桶根目录的兑换码表，格式 {code: {firstUseAt: null, savesUsed: 0, maxSaves: 3}}
   - codes-list.txt：这次新生成的码，一行一个，卖家每单复制一个发给买家，发过的划掉，别整份外传。
   默认输出目录在 edgeone-deploy 外面（hidden_files/codes-out），绝不能放进发布目录、绝不能传到仓库，
   否则整份码单会被公开部署出去，任何人都能拿码白做。
   规则：8 位随机字母数字（去掉容易混淆的 0/O/1/I/l）；一个码 7 天有效（从买家第一次验码成功起算）、最多生成 3 张卡；
   成品卡和二维码长期有效（不设过期，前提是别删桶、别停 EdgeOne 站点）。 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"; // 去掉 0/O/1/I/l
const CODE_LEN = 8;
const MAX_SAVES = 3;

function main() {
  const args = process.argv.slice(2);
  const count = parseInt(args[0] || "50", 10);
  if (!count || count < 1 || count > 1000) {
    console.error("数量不对：1–1000 之间，例如 node tools/make-codes.js 50");
    process.exit(1);
  }
  const outDir = path.resolve(args[1] || path.join(__dirname, "..", "..", "codes-out")); // 默认写到发布目录外面，防码单被公开部署
  const existingPath = args[2] ? path.resolve(args[2]) : null;

  let codes = {};
  if (existingPath) {
    const raw = fs.readFileSync(existingPath, "utf8");
    codes = JSON.parse(raw);
    if (!codes || typeof codes !== "object" || Array.isArray(codes)) {
      console.error("已有的 codes.json 格式不对");
      process.exit(1);
    }
  }

  const made = [];
  while (made.length < count) {
    let c = "";
    const buf = crypto.randomBytes(CODE_LEN);
    for (let i = 0; i < CODE_LEN; i++) c += CHARS[buf[i] % CHARS.length];
    if (codes[c] || made.indexOf(c) >= 0) continue; // 和已有码、本批已生成的码都不重复
    codes[c] = { firstUseAt: null, savesUsed: 0, maxSaves: MAX_SAVES };
    made.push(c);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const codesPath = path.join(outDir, "codes.json");
  const listPath = path.join(outDir, "codes-list.txt");
  fs.writeFileSync(codesPath, JSON.stringify(codes, null, 2) + "\n", "utf8");
  fs.writeFileSync(listPath, made.join("\n") + "\n", "utf8");

  console.log("生成 " + made.length + " 个兑换码（8 位，去掉了 0/O/1/I/l）");
  console.log("codes.json: " + codesPath + "（共 " + Object.keys(codes).length + " 个码，上传到 COS 桶根目录" + (existingPath ? "，已合并原有码，原有码的状态没动" : "") + "）");
  console.log("codes-list.txt: " + listPath + "（这次新生成的 " + made.length + " 个码：卖家码单，每单复制一个发给买家，发过的划掉，别整份外传）");
  console.log("规则：一个码 7 天有效（从买家第一次验码成功起算）、最多生成 3 张卡；成品卡和二维码长期有效。");
}

main();

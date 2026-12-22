#!/usr/bin/env node
// 揀定主播：把候選圖凍結成 assets/presenter/presenter.png
//
//   node pick-presenter.mjs --file female-02-seed20261018.png
//   node pick-presenter.mjs --list
//
// 為何要「凍結」而唔係每次生成：頻道主播必須每一集都係同一張臉。
// 就算同一個 seed、同一句提示詞，模型版本或者取樣實作有少少唔同都會變樣 ——
// 所以一定要有一個固定檔案做唯一真相，唔可以靠「再生成一次應該一樣」。
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const dir = path.join(import.meta.dirname, "assets", "presenter");
const candDir = path.join(dir, "candidates");
const file = arg("file", null);

if (!file) {
  if (!existsSync(candDir)) {
    console.error(`搵唔到候選目錄：${candDir}\n先跑：node gen-presenter.mjs --count 4`);
    process.exit(1);
  }
  const files = readdirSync(candDir).filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f)).sort();
  if (!files.length) {
    console.error("候選目錄係空，先跑 gen-presenter.mjs。");
    process.exit(1);
  }
  console.log(`候選（${files.length} 張）→ ${candDir}\n`);
  for (const f of files) {
    console.log(`  ${f}　${(statSync(path.join(candDir, f)).size / 1024).toFixed(0)} KB`);
  }
  console.log(`\n揀一張：node pick-presenter.mjs --file <檔名>`);
  process.exit(0);
}

const src = path.join(candDir, file);
if (!existsSync(src)) {
  console.error(`搵唔到：${src}`);
  process.exit(1);
}

const dst = path.join(dir, "presenter.png");
copyFileSync(src, dst);
const meta = {
  file: "presenter.png",
  source: file,
  pickedAt: new Date().toISOString(),
  // 用途同限制一齊記錄，唔可以只記來源 —— 將來換人時要知呢張圖係咩身份。
  role: "頻道 AI 虛擬主播（虛構人物，非任何真人）",
  disclosure: "畫面必須顯示「AI 虛擬主播」字樣（見 DIGITAL-HUMAN.md）",
  generator: "FLUX.1-schnell（Apache-2.0）",
};
writeFileSync(path.join(dir, "presenter.json"), JSON.stringify(meta, null, 2), "utf8");

console.log(`✅ 已凍結主播 → ${dst}`);
console.log(`   來源：${file}`);
console.log(`   紀錄：${path.join(dir, "presenter.json")}`);
console.log("   之後所有集數一律用呢張圖，唔會再重新生成。");

#!/usr/bin/env node
// 第 4A 環：生成虛擬主播肖像（FLUX.1-schnell，Apache-2.0）
//
//   node gen-presenter.mjs --count 4                 # 男 4 張
//   node gen-presenter.mjs --sex female --count 4    # 女 4 張
//   node gen-presenter.mjs --sex both --count 6      # 男女各半
//
// 產出：assets/presenter/candidates/<sex>-<n>-seed<seed>.png
//
// ── 為何要「生成候選、揀一個、凍結」
// 頻道主播必須**每一集都係同一張臉**，唔可以今集一個樣。所以做法係：
// 生成一批候選 → 揀一張 → 放入 assets/presenter/ 凍結 → 之後所有集數重用同一張。
// 唔可以每次即時生成（就算同一個 seed，模型更新或者參數有少少唔同都會變樣）。
//
// ── 為何所有限制都寫喺「正面提示詞」
// FLUX.1-schnell 係蒸餾模型，**設計上用 cfg = 1.0**，即係負面提示詞根本冇作用
// （cfg=1 冇引導，negative conditioning 唔會被用到）。所以「唔要文字、唔要水印」
// 一定要寫入正面提示詞，唔可以靠 negative prompt —— 呢個係 FLUX 使用者好常見嘅誤解。
//
// ── 合規（見 DIGITAL-HUMAN.md）
// · 提示詞明確寫 "fictional"：生成嘅係不存在嘅人，唔係任何真人
// · 畫面會加「AI 虛擬主播」字樣（喺 stage3 做）
// · 唔可以生成任何可辨識嘅真人、名人、公眾人物
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { comfyStats, download, filesOf, freeVram, submit, waitFor } from "./lib/comfy.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}

const CKPT = arg("ckpt", "flux1-schnell-fp8.safetensors");
const COUNT = Number(arg("count", "4"));
const SEX = arg("sex", "male");
const W = Number(arg("width", "832"));
const H = Number(arg("height", "1216"));
const STEPS = Number(arg("steps", "4"));
const BASE_SEED = Number(arg("seed", "20261011"));

const outDir = path.join(import.meta.dirname, "assets", "presenter", "candidates");
mkdirSync(outDir, { recursive: true });

/**
 * 提示詞。刻意寫得好具體 —— 主播要專業、中立、易認，而且唔可以有文字或標誌。
 * 背景用深藍／teal 漸變，同頻道視覺一致，之後合成時容易去背或壓暗。
 */
const SUBJECT = {
  male:
    "photorealistic studio portrait of a fictional East Asian male news presenter, early 30s, short neat black hair, " +
    "clean shaven, wearing a dark navy suit jacket over a light grey shirt, calm confident neutral expression, " +
    "looking straight at the camera, head and shoulders centred with headroom",
  female:
    "photorealistic studio portrait of a fictional East Asian female news presenter, late 20s, neat shoulder-length black hair, " +
    "wearing a dark navy blazer over a plain light blouse, calm confident neutral expression, " +
    "looking straight at the camera, head and shoulders centred with headroom",
};

const STYLE =
  ", professional broadcast lighting, soft key light from camera left, subtle rim light, " +
  "plain dark teal to navy gradient studio background, shallow depth of field, 85mm lens, " +
  "sharp focus on the eyes, natural skin texture, high detail, 8k, " +
  "no text, no letters, no words, no numbers, no watermark, no logo, no signature, no caption, " +
  "no graphics, single person only, no hands";

export function presenterWorkflow({ ckpt, prompt, width, height, seed, steps }) {
  return {
    1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
    2: { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: prompt } },
    3: { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    4: {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["2", 0],
        // FLUX schnell 用 cfg = 1.0，負面條件實際上唔會被使用；保留接線只為圖形完整。
        negative: ["2", 0],
        latent_image: ["3", 0],
        seed,
        steps,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1.0,
      },
    },
    5: { class_type: "VAEDecode", inputs: { samples: ["4", 0], vae: ["1", 2] } },
    6: { class_type: "SaveImage", inputs: { images: ["5", 0], filename_prefix: "presenter/gen" } },
  };
}

try {
  const st = await comfyStats();
  console.log(`ComfyUI：在線，可用 VRAM ${st.vramFreeGb}／${st.vramTotalGb} GB`);
} catch (e) {
  console.error(`✖ 連唔到本機 ComfyUI（${e.message}）。請先啟動 ComfyUI（127.0.0.1:8188）。`);
  process.exit(1);
}
await freeVram();
await new Promise((r) => setTimeout(r, 3000));

console.log(`模型：${CKPT}　${W}x${H}　${STEPS} 步　cfg 1.0　生成 ${COUNT} 張（${SEX}）\n`);

const plan = [];
for (let i = 0; i < COUNT; i++) {
  const sex = SEX === "both" ? (i % 2 === 0 ? "male" : "female") : SEX;
  if (!SUBJECT[sex]) {
    console.error(`--sex 只接受 male、female 或 both（收到 ${SEX}）`);
    process.exit(1);
  }
  const seed = BASE_SEED + i * 7919;
  plan.push({ i: i + 1, sex, seed, prompt: SUBJECT[sex] + STYLE });
}

const made = [];
for (const job of plan) {
  const tag = `${job.sex}-${String(job.i).padStart(2, "0")}-seed${job.seed}`;
  const dst = path.join(outDir, `${tag}.png`);
  if (existsSync(dst) && statSync(dst).size > 0) {
    console.log(`▶ ${tag}：已存在，跳過`);
    made.push(dst);
    continue;
  }
  process.stdout.write(`▶ ${job.i}/${plan.length} ${tag} … `);
  try {
    const wf = presenterWorkflow({ ckpt: CKPT, prompt: job.prompt, width: W, height: H, seed: job.seed, steps: STEPS });
    const id = await submit(wf);
    const entry = await waitFor(id, { timeoutMs: 10 * 60 * 1000 });
    const files = filesOf(entry).filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f.filename));
    if (!files.length) throw new Error("工作完成但搵唔到輸出圖片");
    writeFileSync(dst, await download(files[files.length - 1]));
    console.log(`✅ ${(statSync(dst).size / 1024).toFixed(0)} KB`);
    made.push(dst);
  } catch (e) {
    console.log(`✖ 失敗：${e.message}`);
  }
}

console.log(`\n完成 ${made.length}/${plan.length} 張 → ${outDir}`);
console.log("下一步：打開資料夾揀一張，然後：node pick-presenter.mjs --file <檔名>");

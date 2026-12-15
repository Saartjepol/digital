import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..');

const wasmSrcDir = join(projectRoot, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const publicMediapipeDir = join(projectRoot, 'public', 'mediapipe');
const wasmDestDir = join(publicMediapipeDir, 'wasm');
const modelDestPath = join(publicMediapipeDir, 'hand_landmarker.task');
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

function copyWasmFiles() {
  if (!existsSync(wasmSrcDir)) {
    throw new Error(
      `MediaPipe WASM source directory not found at ${wasmSrcDir}. Run "npm install" first.`,
    );
  }
  mkdirSync(wasmDestDir, { recursive: true });
  const entries = readdirSync(wasmSrcDir);
  let copied = 0;
  for (const name of entries) {
    const src = join(wasmSrcDir, name);
    const dest = join(wasmDestDir, name);
    if (statSync(src).isFile()) {
      copyFileSync(src, dest);
      copied += 1;
    }
  }
  console.log(`[setup-mediapipe] Copied ${copied} WASM files to ${wasmDestDir}`);
}

async function downloadModelIfNeeded() {
  mkdirSync(publicMediapipeDir, { recursive: true });
  if (existsSync(modelDestPath) && statSync(modelDestPath).size > 0) {
    console.log(
      `[setup-mediapipe] Model already exists (${statSync(modelDestPath).size} bytes), skipping download.`,
    );
    return;
  }

  console.log(`[setup-mediapipe] Downloading hand_landmarker.task from ${MODEL_URL}...`);
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    throw new Error(`Failed to download hand_landmarker.task: HTTP ${res.status} ${res.statusText}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error('Downloaded hand_landmarker.task is empty');
  }
  writeFileSync(modelDestPath, buffer);
  console.log(`[setup-mediapipe] Saved ${buffer.length} bytes to ${modelDestPath}`);
}

async function main() {
  copyWasmFiles();
  await downloadModelIfNeeded();
}

main().catch((err) => {
  console.error('[setup-mediapipe] Error:', err);
  process.exit(1);
});

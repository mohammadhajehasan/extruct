#!/usr/bin/env node
/**
 * scripts/build-desktop.js — بناء واجهة Next.js كملفات ساكنة (out/)
 * لتضمينها داخل تطبيق سطح المكتب (Tauri/Rust).
 *
 * يعمل على Windows و Linux/macOS (يمرّر NEXT_OUTPUT=export دون الاعتماد
 * على صيغة VAR=value المدعومة في bash فقط).
 */
const { spawn } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

const child = spawn(process.execPath, [nextBin, "build"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    NEXT_OUTPUT: "export",
    NEXT_TELEMETRY_DISABLED: "1",
  },
});

child.on("exit", (code) => process.exit(code ?? 1));

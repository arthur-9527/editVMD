import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ mode }) => ({
  // Electron 生产包通过 file:// 加载，必须使用相对资源路径；Web 版保持默认根路径。
  base: mode === "desktop" ? "./" : "/",
  plugins: [react(), tailwindcss()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      // 开发期把 /api 代理到后端（ws: true 让 /api/ai/ws 的 WebSocket 也能过）
      "/api": {
        target: "http://127.0.0.1:8200",
        changeOrigin: true,
        ws: true,
      },
    },
  },
}));

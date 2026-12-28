import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  base: "./",
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        overlay: resolve(__dirname, "overlay.html"),
        pin: resolve(__dirname, "pin.html"),
        settings: resolve(__dirname, "settings.html"),
        longFrame: resolve(__dirname, "long-frame.html"),
        longHud: resolve(__dirname, "long-hud.html"),
        pinAction: resolve(__dirname, "pin-action.html"),
      },
    },
  },
});

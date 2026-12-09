import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const target = "http://localhost:8790";
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: {
      "/api": { target, ws: true },
      "/login": target,
      "/logout": target,
    },
  },
});

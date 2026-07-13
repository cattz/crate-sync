import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        // VITE_API_TARGET lets e2e runs point at an isolated API instance
        target: process.env.VITE_API_TARGET ?? "http://localhost:3100",
        changeOrigin: true,
      },
    },
  },
});

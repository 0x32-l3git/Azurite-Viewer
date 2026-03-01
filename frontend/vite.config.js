import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // Use the React plugin to enable JSX transform and fast refresh.
  plugins: [react()],
  server: {
    // Proxy /api to the backend container so the frontend can call it locally.
    proxy: {
      "/api": "http://backend:8000"
    }
  }
});

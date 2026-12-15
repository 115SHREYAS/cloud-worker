import type { NextConfig } from "next";

const API_BACKEND_URL = process.env.API_INTERNAL_URL || "http://127.0.0.1:3001";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.1.12"],
  transpilePackages: ["@cloud-worker/shared"],
  async headers() {
    return [{
      source: "/sw.js",
      headers: [{ key: "Cache-Control", value: "no-cache" }],
    }];
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${API_BACKEND_URL}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;

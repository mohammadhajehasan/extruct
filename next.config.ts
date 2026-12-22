import type { NextConfig } from "next";

// NEXT_OUTPUT=export → بناء ساكن (out/) لتطبيق سطح المكتب Tauri.
// بدونه يبقى السلوك الافتراضي (next start / Render) كما هو.
const isDesktopExport = process.env.NEXT_OUTPUT === "export";

const nextConfig: NextConfig = {
  /* config options here */
  output: isDesktopExport ? "export" : undefined,
  images: isDesktopExport ? { unoptimized: true } : undefined,
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
};

export default nextConfig;

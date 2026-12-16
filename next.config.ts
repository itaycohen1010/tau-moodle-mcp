import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep the PDF and Office parsers out of the bundler; they run as plain Node modules.
  serverExternalPackages: ["unpdf", "mammoth", "jszip"],
  poweredByHeader: false,
};

export default nextConfig;

import type { NextConfig } from "next";

const config: NextConfig = {
  // @tomato/core is TypeScript source inside the monorepo; Next compiles it.
  transpilePackages: ["@tomato/core"],
};

export default config;

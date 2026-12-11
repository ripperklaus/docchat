import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const apiUrl = process.env.API_URL || "http://localhost:4000";

const nextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  // The browser only ever talks to this origin; /api/* is proxied to Express.
  // Same-origin means the session cookie is first-party, httpOnly and SameSite=Lax, with no CORS surface.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }];
  },
  experimental: {
    proxyTimeout: 120_000,
    // npm workspaces hoist node_modules to the repo root; trace from there for the standalone build.
    outputFileTracingRoot: path.join(here, "../.."),
  },
};

export default nextConfig;

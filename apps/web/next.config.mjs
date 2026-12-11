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
  experimental: { proxyTimeout: 120_000 },
};

export default nextConfig;

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server output for container/Railway deploys (smaller runtime,
  // no need to ship node_modules). `next start` continues to work locally.
  output: "standalone",
  // A Delete account that confirmed it's you comes back to where Delete account now lives.
  async redirects() {
    return [
      {
        source: "/settings",
        has: [{ type: "query", key: "delete", value: "1" }],
        destination: "/settings/security",
        permanent: false,
      },
      // A stale link to Clerk's old sign-in landing page opens the app rather than a 404.
      { source: "/sso-callback", destination: "/", permanent: false },
    ];
  },
  // A sign-in callback URL carries the provider's one-time code.
  async headers() {
    return [
      {
        source: "/auth/:provider(oidc|google|github)/callback",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
      {
        // Approving an agent is one click: no other site may frame it, and its address carries the request.
        source: "/oauth/authorize",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
      {
        // A vendored font never changes in place: new bytes go in a new version directory.
        source: "/fonts/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;

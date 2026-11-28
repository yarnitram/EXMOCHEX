import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typescript: {
    // Typechecking is strictly enforced in CI via `npx tsc --noEmit` prior to Docker build.
    // Skipping duplicate typechecking inside `next build` saves ~600MB RAM on Proxmox LXC.
    ignoreBuildErrors: true,
  },
  experimental: {
    // Cap worker count so Next.js does not read Proxmox host's 16 CPU threads
    // and spawn 15 workers that exhaust LXC RAM.
    cpus: 2,
    workerThreads: false,
  },
};

export default nextConfig;

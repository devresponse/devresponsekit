# syntax=docker/dockerfile:1
#
# Production image for devresponsekit.
#
# Multi-stage build that produces a thin, non-root runtime image from
# Next.js' standalone output (`output: "standalone"` in next.config.mjs):
# the final image is `node server.js` plus only the traced runtime deps —
# not the full repo or dev dependencies.
#
# Build:   docker build -t devresponsekit .
#          (browser-side Sentry values are --build-arg; see docs/docker.md §2)
# Run:     see docs/docker.md (env vars + run/deploy + migrations)
#
# NOTE: database migrations are NOT run by this image's CMD. They are a
# separate one-off step run BEFORE traffic is routed — see docs/docker.md.

# ─────────────────────────────────────────────────────────────────────
# Stage 1 — builder: install all deps and produce the standalone bundle.
# Debian "slim" (not Alpine) so native modules like `sharp` (Next image
# optimization) use prebuilt glibc binaries. Digest-pinned for reproducibility
# + supply-chain integrity; bump the tag AND digest together (see docs/docker.md
# "Hardening"). Digest is the multi-arch index for `node:24-bookworm-slim`
# (created 2026-12-19). Dependabot's `docker` ecosystem (.github/dependabot.yml)
# proposes digest bumps; keep BOTH stages on the same digest.
# ─────────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS builder

ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    CI="true" \
    NEXT_TELEMETRY_DISABLED="1"
WORKDIR /app

# corepack ships with Node and pins pnpm to the `packageManager` field.
RUN corepack enable

# Install against the committed lockfile first so this layer caches until
# dependencies actually change. `.npmrc` carries node-linker=hoisted.
COPY package.json pnpm-lock.yaml .npmrc ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

# Build the standalone server. `next build` sets
# NEXT_PHASE=phase-production-build, so src/lib/env.ts substitutes
# placeholders — NO real secrets are needed or baked in at build time.
COPY . .

# F-108: the browser's Sentry values are BUILD arguments. `next build` copies
# every NEXT_PUBLIC_* variable set while it runs into the bundles it emits,
# and the browser has no other way to read one, so a DSN given only to
# `docker run` got server-side capture and no browser errors, Web Vitals or
# replay. These are the variables src/instrumentation-client.ts reads (pass
# them with --build-arg, docs/docker.md §2). ARG and not ENV on purpose: an
# ARG nobody passes stays unset, while `ENV X=$X` would set it to "" and Next
# would inline that empty string over the value the server reads at run time.
# NEXT_PUBLIC_APP_URL, NEXT_PUBLIC_APP_NAME and NEXT_PUBLIC_PRODUCTION_HOST
# are deliberately absent: the server reads them at run time, and a build
# value would freeze them into the server bundle too, tying the image to one
# environment.
ARG NEXT_PUBLIC_SENTRY_DSN
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT
ARG NEXT_PUBLIC_SENTRY_RELEASE
ARG NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE
ARG NEXT_PUBLIC_SENTRY_REPLAYS_SESSION_SAMPLE_RATE
ARG NEXT_PUBLIC_SENTRY_REPLAYS_ERROR_SAMPLE_RATE
# Source-map upload: the Sentry build plugin runs only with the DSN above and
# uploads only with SENTRY_AUTH_TOKEN. The token is a secret, so it arrives as
# a BuildKit secret (`--secret id=sentry_auth_token,env=SENTRY_AUTH_TOKEN`),
# never as an ARG: build arguments are recorded in the image history.
ARG SENTRY_ORG
ARG SENTRY_PROJECT
# An argument passed EMPTY (`--build-arg X=` from a script whose variable was
# unset) is set to "", so it is unset here for the same reason as above.
RUN --mount=type=secret,id=sentry_auth_token,env=SENTRY_AUTH_TOKEN \
    for name in $(env | sed -n 's/^\(NEXT_PUBLIC_[A-Za-z0-9_]*\)=$/\1/p'); do unset "$name"; done \
 && pnpm build

# ─────────────────────────────────────────────────────────────────────
# Stage 2 — runner: copy only the standalone server + static assets and
# run as an unprivileged user.
# ─────────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runner

ENV NODE_ENV="production" \
    NEXT_TELEMETRY_DISABLED="1" \
    PORT="3000" \
    HOSTNAME="0.0.0.0"
WORKDIR /app

# Debian shipped libpcre2-8-0 10.42-1+deb12u1 for CVE-2026-86145 (out-of-bounds
# write -> arbitrary code execution via a crafted regex) and CVE-2026-89161
# (memory corruption in pcre2_jit_match), but the upstream node:24-bookworm-slim
# rebuild still carries 10.42-1, so no digest bump clears them. Pull the patched
# package directly rather than muting the finding: this project's stance is that
# a mute outlives the problem it describes (see the CLI-stripping note below and
# the header of `.trivyignore`). Remove this step once the base image catches up.
#
# The same holds for the Debian security fixes trivy found on 2026-12-09 in
# packages the slim image already ships: apt 2.6.2 (CVE-2026-109518, code
# execution via hard link reuse), libpam-modules 1.5.2-6+deb12u3
# (CVE-2025-6020), libzstd1 1.5.4+dfsg2-5+deb12u1 (CVE-2026-124851),
# perl-base 5.36.0-7+deb12u4 (CVE-2026-13221, critical, and six more) and
# zlib1g 1:1.2.13.dfsg-1+deb12u1 (CVE-2026-85091). `install` of a package
# that is present upgrades it to the patched bookworm-security version.
#
# And for those trivy found on 2026-12-11: util-linux 2.38.1-5+deb12u4
# (CVE-2026-53613, a TOCTOU in the mount program), whose binary packages the
# image ships as bsdutils, libblkid1, libmount1, libsmartcols1, libuuid1,
# mount, util-linux and util-linux-extra, and glibc 2.36-9+deb12u15
# (CVE-2026-136270, privilege escalation in AT_SECURE programs), as libc6 and
# libc-bin.
#
# And for the one trivy found on 2026-12-21: login and passwd
# 1:4.13+dfsg1-1+deb12u2 (CVE-2026-150246, a symlink race in shadow-utils that
# leads to local privilege escalation).
RUN apt-get update \
 && apt-get install --no-install-recommends -y \
      libpcre2-8-0 apt libpam-modules libzstd1 perl-base zlib1g \
      bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux \
      util-linux-extra libc6 libc-bin login passwd \
 && rm -rf /var/lib/apt/lists/*

# Non-root runtime user.
RUN groupadd --system --gid 1001 nodejs \
 && useradd --system --uid 1001 --gid nodejs nextjs

# Strip the package-manager CLIs the base image bundles (npm + its vendored
# node_modules, npx, corepack, yarn). The runtime is `node server.js` only and
# never invokes them, yet npm's bundled dependencies (tar, pacote, minimatch/
# brace-expansion, ip-address, sigstore, picomatch, …) are what the Trivy image
# scan kept flagging — a whole class of "fixable HIGH/CRITICAL" findings that
# are unreachable in production and that no app-side dependency bump can clear.
# Removing them keeps `.trivyignore` empty of npm-CLI mutes and shrinks the
# runtime attack surface (nothing in the image can install packages).
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

# `.next/standalone` already contains server.js + the minimal traced
# node_modules; `.next/static` and `public` are served by it. `docs/` and
# `help/` are the in-app viewers' source roots (DOCS_ROOT/HELP_ROOT default
# to <cwd>/docs and <cwd>/help) — copy them so both viewers work out of
# the box.
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/docs ./docs
COPY --from=builder --chown=nextjs:nodejs /app/help ./help

USER nextjs
EXPOSE 3000

# Wire the readiness endpoint to the container health status. /api/health/ready
# returns 503 when the env fails its schema, the DB is unreachable, a core
# migration this image needs is missing from app_schema_migrations, OR Better
# Auth's own schema check finds a table or column missing (F-26), so this
# reports the container healthy only when it can actually serve — not the
# instant the process starts, and not before the migrate init step has run
# (Compose `service_healthy`, Swarm, and `docker run` all read this). Node 24 ships a global `fetch`; Docker's `--timeout` bounds the probe,
# and `--start-period` keeps boot-time failures from counting.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The Next.js standalone server reads PORT / HOSTNAME from the env above.
CMD ["node", "server.js"]

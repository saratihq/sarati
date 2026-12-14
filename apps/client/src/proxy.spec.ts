import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type * as RouteDiscovery from "next/dist/build/route-discovery";
import type * as Swc from "next/dist/build/swc";
import type { PAGE_TYPES } from "next/dist/lib/page-types";
import type * as ConfigShared from "next/dist/server/config-shared";
import type * as FindPageFile from "next/dist/server/lib/find-page-file";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { config, proxy } from "@/proxy";
import nextConfig from "../next.config";

const ORIGIN = "https://app.sarati.test";

function visit(path: string, cookie?: string) {
  const request = new NextRequest(`${ORIGIN}${path}`, cookie ? { headers: { cookie } } : undefined);
  return proxy(request);
}

function loginRedirectFor(path: string): URL {
  const location = visit(path)?.headers.get("location");
  if (!location) throw new Error(`no redirect for ${path}`);
  return new URL(location);
}

const nextInternal = createRequire(import.meta.url);
type CompileMatchers = (matcher: typeof config.matcher, nextConfig: object) => { regexp: string }[];
const { getMiddlewareMatchers } = nextInternal("next/dist/build/analysis/get-page-static-info") as {
  getMiddlewareMatchers: CompileMatchers;
};
const matchers = getMiddlewareMatchers(config.matcher, {}).map(({ regexp }) => new RegExp(regexp));
const matches = (pathname: string) => matchers.some((matcher) => matcher.test(pathname));

function decoded(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

// Next's router (resolve-routes.js) runs the proxy when the pathname or its decoded form matches; unstable_doesMiddlewareMatch tries only the first.
function runsOn(url: string): boolean {
  const { pathname } = new URL(url, ORIGIN);
  return matches(pathname) || matches(decoded(pathname));
}

const { collectAppFiles, createPagesMapping, processAppRoutes } = nextInternal(
  "next/dist/build/route-discovery",
) as typeof RouteDiscovery;
const { loadBindings } = nextInternal("next/dist/build/swc") as typeof Swc;
const { defaultConfig } = nextInternal("next/dist/server/config-shared") as typeof ConfigShared;
const { createValidFileMatcher } = nextInternal("next/dist/server/lib/find-page-file") as typeof FindPageFile;

const CLIENT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Git exports GIT_DIR to hooks and `rebase -x` in a linked worktree; inherited, it points every call at the caller's repo.
function git(cwd: string, args: string[]): string {
  const env = { ...process.env };
  for (const name of Object.keys(env).filter((key) => key.startsWith("GIT_"))) delete env[name];
  return execFileSync("git", args, { cwd, encoding: "utf8", env });
}

// git precomposes names on macOS while readdir returns them as stored, so both sides compare in NFC.
function shippableFiles(root: string): Set<string> {
  const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "public", "src/app"]);
  return new Set(listed.split("\0").map((path) => path.normalize("NFC")));
}

function publicFiles(root: string, shippable: Set<string>): string[] {
  return readdirSync(join(root, "public"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => shippable.has(path.normalize("NFC")))
    .map((path) => path.slice("public".length));
}

async function appMetadataRoutes(root: string, shippable: Set<string>): Promise<string[]> {
  // Until its bindings load, SWC parses nothing, so an icon.tsx with generateImageMetadata would map to /icon, not /icon/<id>.
  await loadBindings();
  const appDir = join(root, "src/app");
  const pageExtensions = nextConfig.pageExtensions ?? defaultConfig.pageExtensions;
  const fileMatcher = createValidFileMatcher(pageExtensions, appDir);
  const { appPaths } = await collectAppFiles(appDir, fileMatcher);
  const pagePaths = appPaths.filter(
    (path) => fileMatcher.isMetadataFile(path) && shippable.has(`src/app${path}`.normalize("NFC")),
  );
  const mapped = await createPagesMapping({
    isDev: false,
    pageExtensions,
    pagePaths,
    pagesType: "app" as PAGE_TYPES.APP,
    pagesDir: undefined,
    appDir,
    appDirOnly: true,
  });
  const { appRoutes, appRouteHandlers } = processAppRoutes(mapped, fileMatcher, root, true);
  return [...appRoutes, ...appRouteHandlers].map(({ route }) => route);
}

async function servedFiles(root: string): Promise<string[]> {
  const shippable = shippableFiles(root);
  return [...publicFiles(root, shippable), ...(await appMetadataRoutes(root, shippable))];
}

function initRepo(root: string, files: string[], precompose = true): void {
  mkdirSync(root, { recursive: true });
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  git(root, ["init", "-q", "--template="]);
  git(root, ["config", "core.excludesFile", devNull]);
  git(root, ["config", "core.precomposeunicode", String(precompose)]);
}

const STATIC_FILE_EXTENSIONS = [
  "htm",
  "html",
  "css",
  "js",
  "jpg",
  "jpeg",
  "webp",
  "png",
  "gif",
  "svg",
  "ttf",
  "woff",
  "woff2",
  "ico",
  "csv",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "zip",
  "webmanifest",
];

describe("proxy: what a signed-out visitor reaches", () => {
  it.each([
    "/login",
    "/signup",
    "/forgot-password",
    "/auth/oidc/callback",
    "/auth/google/callback",
    "/auth/github/callback",
    "/integrations/callback",
    "/account-deleted",
    "/api/health",
    "/join",
    "/join/inv-1",
    "/join/inv-1/anything/below",
    "/login?redirect_url=%2Fworkflows%2F42",
    "/auth/google/callback?code=c-1&state=st-1",
    "/join/inv%201",
  ])("lets %s through", (path) => {
    expect(visit(path)).toBeUndefined();
  });

  it.each([
    "/",
    "/workflows/42",
    "/settings/security",
    "/approvals",
    "/templates/slack-digest",
    "/integrations",
    "/sso-callback",
    "/joinx",
    "/join-us",
    "/loginx",
    "/login/extra",
    "/LOGIN",
    "/Join/inv-1",
    "/api/healthz",
    "/api/health/x",
    "/auth/oidc",
    "/auth/saml/callback",
    "/%6Cogin",
    "/%",
    "/join/%E0%A4%A",
    "/join/inv%",
    "//login",
    "//join/inv-1",
  ])("sends %s to /login", (path) => {
    const to = loginRedirectFor(path);
    expect(to.origin + to.pathname).toBe(`${ORIGIN}/login`);
  });

  it("lets a gated path through with a session cookie, which it checks only for presence", () => {
    expect(visit("/workflows/42", `${LOCAL_SESSION_COOKIE}=anything`)).toBeUndefined();
    expect(visit("/%", `${LOCAL_SESSION_COOKIE}=anything`)).toBeUndefined();
    expect(visit("/workflows/42", `${LOCAL_SESSION_COOKIE}=`)?.headers.get("location")).toBe(
      `${ORIGIN}/login?redirect_url=%2Fworkflows%2F42`,
    );
  });
});

describe("proxy: the sign-in bounce", () => {
  it("carries a deep link to /login as redirect_url", () => {
    const to = loginRedirectFor("/workflows/42/overview?branch=feat%2Fx");
    expect(to.searchParams.get("redirect_url")).toBe("/workflows/42/overview?branch=feat%2Fx");
  });

  it("carries no redirect_url for the dashboard", () => {
    expect(loginRedirectFor("/").searchParams.has("redirect_url")).toBe(false);
  });

  it("carries a malformed path back as it came, still on this origin", () => {
    const returnTo = loginRedirectFor("/join/%E0%A4%A").searchParams.get("redirect_url");
    expect(returnTo).toBe("/join/%E0%A4%A");
    expect(new URL(returnTo!, ORIGIN).origin).toBe(ORIGIN);
  });

  it.each(["//evil.com", "//evil.com/join/abc", "/.//evil.com", "//evil.com/login"])(
    "never echoes a path that would leave the origin: %s",
    (path) => {
      const to = loginRedirectFor(path);
      expect(to.origin + to.pathname).toBe(`${ORIGIN}/login`);
      const returnTo = to.searchParams.get("redirect_url");
      if (returnTo !== null) expect(new URL(returnTo, ORIGIN).origin).toBe(ORIGIN);
    },
  );
});

describe("proxy: where it runs", () => {
  it("never answers a file under public/ or an app metadata route with a sign-in redirect", async () => {
    const served = await servedFiles(CLIENT_ROOT);
    expect(served).toEqual(expect.arrayContaining(["/favicon.ico", "/icon.svg", "/fonts/inter/v20/latin.woff2"]));
    expect(served.filter(runsOn)).toEqual([]);
  });

  it.each([true, false])(
    "lists a served file whose name git spells in another Unicode form than the disk, with core.precomposeunicode=%s",
    async (precompose) => {
      const root = mkdtempSync(join(tmpdir(), "served-files-"));
      try {
        const decomposed = "cafe\u0301";
        initRepo(root, [`public/${decomposed}.svg`, `src/app/${decomposed}/icon.svg`], precompose);
        expect(await servedFiles(root)).toEqual([`/${decomposed}.svg`, `/${decomposed}/icon.svg`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("walks only its own repo, whatever git variables and global git config the caller has", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "served-files-"));
    try {
      const caller = join(scratch, "caller");
      git(scratch, ["init", "-q", caller]);
      const callerConfig = readFileSync(join(caller, ".git/config"), "utf8");
      const home = join(scratch, "home");
      mkdirSync(join(home, "template/info"), { recursive: true });
      writeFileSync(join(home, "template/info/exclude"), "public/\nsrc/\n");
      writeFileSync(join(home, "ignore"), "*.svg\n");
      writeFileSync(
        join(home, ".gitconfig"),
        `[core]\n\texcludesFile = ${join(home, "ignore")}\n[init]\n\ttemplateDir = ${join(home, "template")}\n`,
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("GIT_DIR", join(caller, ".git"));
      const root = join(scratch, "repo");
      initRepo(root, ["public/logo.svg", "src/app/icon.svg"]);
      expect(await servedFiles(root)).toEqual(["/logo.svg", "/icon.svg"]);
      expect(readFileSync(join(caller, ".git/config"), "utf8")).toBe(callerConfig);
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each([
    "/fonts",
    "/fonts/",
    "/fonts/inter/v20",
    "/fonts/inter/v20/OFL.txt",
    "/fonts/inter/v20/latin.woff2",
    "/_next/static/chunks/main.js",
    "/_next/static/css/app.css",
    "/_next/image?url=%2Fa.png&w=64&q=75",
    "/favicon.ico",
    "/icon.svg",
  ])("never answers the static asset %s with a sign-in redirect", (url) => {
    expect(runsOn(url)).toBe(false);
  });

  it.each([
    "/fontsx",
    "/fonts-admin",
    "/_next",
    "/_nextx",
    "/_next/staticx",
    "/_next/imagex",
    "/_next/image/x",
    "/favicon.icox",
    "/x/favicon.ico",
    "/icon.svg/x",
    "/x/icon.svg",
    "/manifest.webmanifest",
    "/brand/logo.png",
    "/x.js/y.css",
    "/workflows/42/overview",
    "/",
    "/api/health",
    "/api/x.css",
    "/data.json",
    "/sso-callback",
    "/join/inv-1",
  ])("runs on %s, which is not a file the app serves", (url) => {
    expect(runsOn(url)).toBe(true);
  });

  it.each([
    "/workflows/1.css/overview",
    "/workflows/x.js/edit",
    "/workflows/1.png/runs",
    "/workflows/a.svg/overview",
    "/workflows/f.woff2/edit",
    ...STATIC_FILE_EXTENSIONS.map((extension) => `/templates/x.${extension}`),
    "/templates/x.jsx",
    "/templates/x.html5",
    "/settings/organizations/x.css",
    "/templates/x%3F.css",
    "/templates/x%3Fy.html",
    "/settings/organizations/a%3Fb.png",
    "/templates/x%0A.css",
  ])("runs on %s, a page whose path has a dot in it, and sends it to /login", (page) => {
    expect(runsOn(page)).toBe(true);
    expect(visit(page)?.headers.get("location")).toBe(`${ORIGIN}/login?redirect_url=${encodeURIComponent(page)}`);
  });
});

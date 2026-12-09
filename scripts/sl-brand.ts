// Names the app "SL Code" in client copy, as T3's trademark policy asks of forks, and keeps
// each catalog's translations for the renamed messages. Run after merging upstream:
//   node scripts/sl-brand.ts
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const FROM = "T3 Code";
const TO = "SL Code";
const SOURCES = ["apps/web/src", "apps/desktop/src", "packages/client-runtime/src"];
// Apps whose catalogs hold messages from SOURCES (client-runtime is scanned by web and mobile).
const CATALOG_APPS = ["apps/web", "apps/desktop", "apps/mobile"];
// Names that identify old installs, other clients or upstream itself, not this app.
const KEEP = [
  "apps/desktop/src/app/DesktopCliShim.ts",
  "apps/desktop/src/app/DesktopCliShim.test.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopUserData.ts",
  "apps/desktop/src/app/DesktopUserData.test.ts",
  "apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts",
  "apps/web/src/components/UpstreamUpdateToast.tsx",
  "apps/web/src/connection/clientMetadata.ts",
  "packages/client-runtime/src/authorization/remote.test.ts",
];

const run = (command: string, cwd = ".") =>
  NodeChildProcess.execSync(command, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const rename = (text: string) => text.replaceAll(FROM, TO);
const readJson = (path: string) => JSON.parse(NodeFS.readFileSync(path, "utf8"));
const catalogDir = (app: string) => `${app}/src/i18n/translations`;
const localesOf = (app: string) =>
  NodeFS.readdirSync(catalogDir(app)).filter((name) => name.endsWith(".json"));

// Per app: renamed English message (as JSON) -> each locale's translation, before keys change.
const saved = new Map<string, Map<string, Record<string, unknown>>>();
for (const app of CATALOG_APPS) {
  const english = readJson(`${catalogDir(app)}/en.json`);
  const catalogs = localesOf(app).map((locale) => [
    locale,
    readJson(`${catalogDir(app)}/${locale}`),
  ]);
  const byMessage = new Map<string, Record<string, unknown>>();
  for (const [key, message] of Object.entries(english)) {
    if (!JSON.stringify(message).includes(FROM)) continue;
    byMessage.set(
      rename(JSON.stringify(message)),
      Object.fromEntries(catalogs.map(([locale, catalog]) => [locale, catalog[key]])),
    );
  }
  saved.set(app, byMessage);
}

for (const source of SOURCES) {
  for (const file of run(`git ls-files -- "${source}/*.ts" "${source}/*.tsx"`).split("\n")) {
    if (file === "" || KEEP.includes(file)) continue;
    const text = NodeFS.readFileSync(file, "utf8");
    if (text.includes(FROM)) NodeFS.writeFileSync(file, rename(text));
  }
}

for (const app of CATALOG_APPS) {
  run("vp run i18n:generate", app);
  const english = readJson(`${catalogDir(app)}/en.json`);
  for (const locale of localesOf(app)) {
    const path = `${catalogDir(app)}/${locale}`;
    const catalog = readJson(path);
    for (const [key, message] of Object.entries(english)) {
      const translated = saved.get(app)?.get(JSON.stringify(message))?.[locale];
      if (translated !== undefined) catalog[key] = JSON.parse(rename(JSON.stringify(translated)));
    }
    NodeFS.writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  }
  run(`vp fmt ${catalogDir(app)}`);
}

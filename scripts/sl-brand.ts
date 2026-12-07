// Names the app "SL Code" in web and desktop copy, as T3's trademark policy asks of forks,
// and keeps each catalog's translations for the renamed messages. Run after merging upstream:
//   node scripts/sl-brand.ts
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const FROM = "T3 Code";
const TO = "SL Code";
const APPS = ["apps/web", "apps/desktop"];
// Names that identify old installs, other clients or upstream itself, not this app.
const KEEP = [
  "apps/desktop/src/app/DesktopCliShim.ts",
  "apps/desktop/src/app/DesktopCliShim.test.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopUserData.ts",
  "apps/desktop/src/app/DesktopAppIdentity.test.ts",
  "apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts",
  "apps/web/src/components/UpstreamUpdateToast.tsx",
  "apps/web/src/connection/clientMetadata.ts",
];

const run = (command: string, cwd = ".") =>
  NodeChildProcess.execSync(command, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const rename = (text: string) => text.replaceAll(FROM, TO);
const readJson = (path: string) => JSON.parse(NodeFS.readFileSync(path, "utf8"));

for (const app of APPS) {
  const catalogDir = `${app}/src/i18n/translations`;
  const locales = NodeFS.readdirSync(catalogDir).filter((name) => name.endsWith(".json"));
  // English message (as JSON) -> each locale's translation, before the keys change.
  const before = readJson(`${catalogDir}/en.json`);
  const translations = new Map<string, Record<string, unknown>>();
  for (const [key, english] of Object.entries(before)) {
    if (!JSON.stringify(english).includes(FROM)) continue;
    translations.set(
      rename(JSON.stringify(english)),
      Object.fromEntries(
        locales.map((locale) => [locale, readJson(`${catalogDir}/${locale}`)[key]]),
      ),
    );
  }

  const files = run(`git ls-files -- "${app}/src/*.ts" "${app}/src/*.tsx"`).split("\n");
  for (const file of files) {
    if (file === "" || KEEP.includes(file)) continue;
    const text = NodeFS.readFileSync(file, "utf8");
    if (text.includes(FROM)) NodeFS.writeFileSync(file, rename(text));
  }

  run("vp run i18n:generate", app);
  const after = readJson(`${catalogDir}/en.json`);
  for (const locale of locales) {
    const path = `${catalogDir}/${locale}`;
    const catalog = readJson(path);
    for (const [key, english] of Object.entries(after)) {
      const translated = translations.get(JSON.stringify(english))?.[locale];
      if (translated !== undefined) catalog[key] = JSON.parse(rename(JSON.stringify(translated)));
    }
    NodeFS.writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  }
  run(`vp fmt ${catalogDir}`);
}

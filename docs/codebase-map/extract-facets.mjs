import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(workDir, "..", "..");
const read = rel => fs.readFileSync(path.join(repo, rel), "utf8");
const app = read("app.js");
const html = read("runme.html");
const sql = read("supabase_setup.sql");
const lines = app.split("\n");
const modalIds = [...new Set([...html.matchAll(/id="([A-Za-z0-9_-]*[Mm]odal[A-Za-z0-9_-]*)"/g)].map(m => m[1]))]
  .filter(id => !/^(modal|modalTitle|modalBody|modalOverlay|modalContent)$/i.test(id));
const facets = [];

// 1) Sezioni interne di app.js (commenti // ===== ... =====)
const sectionRe = /^\/\/ ===== (.+) =====\s*$/;
const sections = [];
let current = { name: "Introduzione", start: 0, lines: 0, functions: 0 };
for (let i = 0; i < lines.length; i++) {
  const match = lines[i].match(sectionRe);
  if (match) {
    sections.push(current);
    current = { name: match[1], start: i + 1, lines: 0, functions: 0 };
  }
  if (/^\s*(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.test(lines[i])) current.functions++;
  current.lines++;
}
sections.push(current);
const functionCount = (app.match(/^\s*(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/gm) || []).length;
const sectionRows = sections
  .filter(section => section.lines > 5)
  .sort((a, b) => b.lines - a.lines)
  .map(section => ({
    label: section.name,
    meta: `${section.lines} righe · ${section.functions} funzioni · da riga ${section.start}`,
    values: { loc: section.lines }
  }));
facets.push({
  id: "sezioni",
  nav: "Sezioni app.js",
  title: "Dentro app.js",
  headline: `${sections.length} sezioni · ${lines.length} righe`,
  sub: "app.js · file unico",
  hero: { v: String(functionCount), l: "funzioni", s: `${lines.length} righe in app.js` },
  sections: [
    {
      kind: "tiles",
      tiles: [
        { v: String(lines.length), l: "righe app.js", s: "applicazione e regole di flusso" },
        { v: String(functionCount), l: "funzioni", s: "dichiarazioni di primo livello" },
        { v: String(sections.length), l: "sezioni", s: "blocchi // ===== … =====" },
        { v: String(modalIds.length), l: "finestre modali", s: "in runme.html" }
      ]
    },
    {
      kind: "barlist",
      title: "Le sezioni più grandi",
      note: "ordinamento per righe della sezione",
      series: [{ k: "loc", label: "righe" }],
      rows: sectionRows.slice(0, 18)
    }
  ]
});

// 2) Dati e sincronizzazione: tabelle Supabase, chiavi storage, entità
const tables = [...sql.matchAll(/create table if not exists public\.(\w+)/g)].map(m => m[1]);
const storageKeys = [...new Set([...app.matchAll(/(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]))].sort();
const cycleKeys = [...new Set([...app.matchAll(/['"](cascade_[a-z_]+)['"]/g)].map(m => m[1]))].filter(key => !storageKeys.includes(key)).sort();
const entityChips = ["pages (pagine)", "phases (fasi)", "levels (zone)", "boxes (modifiche)", "connections (parti)", "tableParamNames", "accessUsers", "focusState", "editHistory"];
facets.push({
  id: "dati",
  nav: "Dati e sync",
  title: "Dati, storage e sincronizzazione",
  headline: `${tables.length} tabelle · ${storageKeys.length} chiavi locali`,
  sub: "supabase_setup.sql · app.js · runme.html",
  sections: [
    {
      kind: "tiles",
      tiles: [
        { v: String(tables.length), l: "tabelle Supabase", s: tables.join(" · ") },
        { v: String(storageKeys.length + cycleKeys.length), l: "chiavi browser", s: "localStorage / sessionStorage" },
        { v: String(modalIds.length), l: "finestre modali", s: "runme.html" },
        { v: "realtime", l: "canale cloud", s: "postgres_changes su diagrams" }
      ]
    },
    {
      kind: "groups",
      title: "Tabelle e canali Supabase",
      groups: [
        { title: "diagrams", accent: true, chips: ["id uuid PK", "name text", "state jsonb", "updated_at timestamptz", "realtime"] },
        { title: "active_users", chips: ["id uuid PK", "user_id text unique", "display_name text", "updated_at timestamptz", "realtime"] },
        { title: "RLS / permessi", chips: ["anon + authenticated", "policy diagrams_all", "policy active_users_all", "publishable key"] }
      ]
    },
    {
      kind: "groups",
      title: "Chiavi nel browser",
      groups: [
        { title: "Salvataggio locale", chips: storageKeys.length ? storageKeys : ["cascade_diagram_app"] },
        { title: "Stato e sincronizzazione", chips: cycleKeys.length ? cycleKeys : ["cascade_local_updated_at"] },
        { title: "Entità del diagramma", chips: entityChips }
      ]
    }
  ]
});

// 3) Finestre modali di runme.html
const modalGroups = [
  { title: "Diagramma e modifiche", chips: modalIds.filter(id => /box|space|conn|level|obligation|reorder/i.test(id)) },
  { title: "Revisione e processo", chips: modalIds.filter(id => /fail|preview|roadmap|history|focus|search/i.test(id)) },
  { title: "App e integrazioni", chips: modalIds.filter(id => !/box|space|conn|level|obligation|reorder|fail|preview|roadmap|history|focus|search/i.test(id)) }
].filter(group => group.chips.length);
if (modalGroups.length) {
  facets.push({
    id: "modali",
    nav: "Modali",
    title: "Finestre modali",
    headline: `${modalIds.length} finestre in runme.html`,
    sub: "id delle finestre e degli overlay",
    sections: [{ kind: "groups", title: "Per area dell'app", groups: modalGroups }]
  });
}

fs.writeFileSync(path.join(workDir, "facets.json"), JSON.stringify({ facets }, null, 2));
console.log(`facets: ${facets.length} facets, ${sectionRows.length} sections, ${tables.length} tables, ${storageKeys.length + cycleKeys.length} storage keys, ${modalIds.length} modals`);

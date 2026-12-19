# Codebase map

Mappa interattiva del progetto: grafo moduli, treemap dei file, sezioni di `app.js`, dati/sync e finestre modali.

Apri `codebase-map.html` nel browser.

## Rigenerare

Dalla root del repository:

```bash
node docs/codebase-map/extract-facets.mjs
node .agents/skills/codebase-map/scripts/scan.mjs docs/codebase-map/map-config.json docs/codebase-map/codebase-data.json
node .agents/skills/codebase-map/scripts/build.mjs docs/codebase-map/map-config.json
```

- `map-config.json`: modulo unico `app` (path `.`), esclusioni `docs/`, `diagrams/`, `.seecode/`.
- `meta.json`: racconto runtime, flusso e descrizione del modulo.
- `extract-facets.mjs`: genera `facets.json` (sezioni, dati e sync, modali) da `app.js`, `runme.html` e `supabase_setup.sql`.
- `codebase-data.json` e `facets.json`: input della build, rigenerati dai comandi sopra.

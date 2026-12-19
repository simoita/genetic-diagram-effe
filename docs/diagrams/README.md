# Diagrammi SeeCode

Diagrammi HTML animati e interattivi del progetto. Ogni diagramma ha uno spec JSON e un HTML generato.

| Spec | HTML | Contenuto |
| --- | --- | --- |
| `architettura-app.json` | `architettura-app.html` | Moduli, stato, salvataggio locale/cloud e Fusion 360 |
| `flusso-parti.json` | `flusso-parti.html` | Regole di uscita, parte fantasma e obbligazione |
| `salvataggio-sync.json` | `salvataggio-sync.html` | Sequenza modifica → salvataggio locale → Supabase |

## Renderizzare

Dalla root del repository:

```bash
node .agents/skills/seecode/scripts/seecode.mjs render docs/diagrams/architettura-app.json
node .agents/skills/seecode/scripts/seecode.mjs render docs/diagrams/flusso-parti.json
node .agents/skills/seecode/scripts/seecode.mjs render docs/diagrams/salvataggio-sync.json
```

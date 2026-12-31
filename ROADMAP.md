---
repo: LightYagami28/flashbrowse
tags: [roadmap]
---

# Roadmap

## Obiettivo

Browser headless e motore di compressione dei token per agenti, in un solo
binario Rust con server MCP (Model Context Protocol) nativo, mantenuto come
fork standalone di flashbrowse.

## Fatto recente

- 1.0.1 e 1.0.2 (2026-11-22): `ResourcePolicy` per il blocco della rete
  (`agent-default`, `text-only`, `full-render`), screenshot affidabile con
  attesa network-idle, seam `CdpDriver`, crate `flashbrowse-bidi` (solo
  scoperta di Firefox), metriche JSONL con `stats`, `doctor` e `update`, log
  JSON.
- 1.0.2 accetta URL senza schema in `open`, `dump`, `bench` e nel tool MCP
  `browser_open`, con normalizzazione e messaggi d'errore che spiegano come
  correggere l'input.
- Documentazione e repo: `docs/ARCHITECTURE.md`, template issue e PR, README
  con badge CI e Release reali, `SECURITY.md` con il contatto del
  manutentore.
- CI con build, test, soak e audit; workflow di release definito.

## In corso

- Nessuna PR aperta.
- 23 branch di lavoro aperti sul fork oltre a `main` (24 ref in totale),
  molti `fix/...` senza PR.
- `flashbrowse-bidi`: scoperta di Firefox e controllo informativo in
  `doctor`; le sessioni BiDi non sono ancora collegate.

## Prossimi passi

1. Fare pulizia dei branch: riprendere i fix ancora validi con una PR per
   ciascuno e archiviare gli altri.
2. Prima release GitHub del fork: oggi l'installer scarica i binari della
   release upstream.
3. Verificare le segnalazioni raccolte e chiuderle con un test o una
   risposta motivata.
4. Completare il motore Firefox BiDi.
5. Controllare le major arretrate del workspace con `cargo outdated` e
   aggiornare dove serve.

## Problemi noti

- Stealth: batte i bot semplici, non il fingerprinting determinato
  (Canvas/Audio/TLS).
- `select` confronta solo testo e valore; l'estrazione Markdown e leggera.
- `flashbrowse setup` scarica Chrome gestito (~120 MB, una volta).
- Nessuna release pubblicata dal fork.

## Blocchi

- Decisione di Light su quali dei 23 branch riprendere e quali abbandonare.
- Attribuzione all'autore originale gia nel README (Nowshad Hossain Rahat,
  Apache-2.0): va mantenuta in ogni file nuovo.

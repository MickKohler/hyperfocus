# Hyperfocus

**Ein PDF. Sonst nichts.** Eine Windows-App für konzentriertes Lernen: Sie sperrt den Bildschirm für eine
feste Zeit auf ein einziges PDF.

- Vollbild, immer im Vordergrund, weitere Monitore werden abgedunkelt
- Alt+Tab, Windows-Taste, Alt+F4 & Co. sind gesperrt (über `helper/keyblock.exe`)
- Ende per Timer oder über den Notausgang (60 zufällige Zeichen abtippen, Einfügen geht nicht)
- Suche, Zoom, dunkle Seiten, zuletzt gelesene Seite wird gemerkt
- **KI-Chat (ab 0.2):** Browserbereich neben dem PDF, in dem du dich bei ChatGPT, Claude, Gemini, Copilot,
  Perplexity, DeepSeek oder Mistral einloggst. Nur diese Seiten (und ihre Logins) sind erreichbar.
  „Folie kopieren“ legt die aktuelle Seite als Bild in die Zwischenablage.

Strg+Alt+Entf lässt sich von keiner App sperren und bleibt immer der Ausweg. Details in [LIESMICH.txt](LIESMICH.txt).

## Entwickeln

```
npm install
npm run icon      # einmalig: build/icon.ico aus src/icon.png
npm run package   # baut out/Hyperfocus-win32-x64
```

Achtung: `npm start` startet die App mit echter Sperre. Ohne Sperre testen: Umgebungsvariable `HF_TEST=1`
setzen (zusammen mit `HF_HARNESS`, einem Testskript).

Gebaut mit Electron und [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0, siehe `src/vendor/pdfjs/LICENSE`).

## Lizenz

MIT

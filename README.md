# Hyperfocus

A small Windows app I use for studying. You pick a PDF and a duration, and until the timer runs out
the screen shows that PDF and nothing else.

During a session the window is fullscreen and stays on top, other monitors go dark, and Alt+Tab,
the Windows key, Alt+F4 and similar shortcuts are blocked (that part is done by `helper/keyblock.exe`).
If you really need out early, there's an emergency exit where you have to type a random 60-character
code by hand. Ctrl+Alt+Del can't be blocked by any app, so that always works as a last resort.

Since 0.2 there's an "AI" button that opens a browser panel next to the PDF. You can log into
ChatGPT, Claude, Gemini, Copilot, Perplexity, DeepSeek or Mistral there and ask questions about
the slides. The panel only allows those sites and their login pages, so it can't be used to browse
anything else. "Copy page" copies the current page as an image so you can paste it into the chat.

Usage notes are in [README.txt](README.txt), which also ships with the app.

## Building

```
npm install
npm run icon
npm run package
```

The app ends up in `out/Hyperfocus-win32-x64`.

Careful with `npm start`: it runs the app with the real lock. To test without it, set `HF_TEST=1`
together with `HF_HARNESS` pointing to a test script.

Built with Electron and [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0, see
`src/vendor/pdfjs/LICENSE`).

## License

MIT

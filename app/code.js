// Shows code with Monaco, the editor that VS Code is made of, for reading only.
// Monaco is too large to be part of this app, so it comes from a public address (jsDelivr). Code from elsewhere must not
// reach the owner's chat, so it runs in a frame with no access to this page, its sign-in or its addresses. The frame gets
// the text of one file, and its policy lets it load from Monaco's own folder and nowhere else.

import { el } from '/guide.js';

const MONACO = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.58.0/min/';

/** Runs inside the frame, so it can't use anything from outside this function. */
function inFrame(monacoAddress) {
  const tell = (message) => parent.postMessage(message, '*');

  // The page can't see what happens in here, and it rests when nobody uses it.
  let told = 0;
  for (const type of ['pointerdown', 'pointermove', 'touchmove', 'wheel', 'keydown']) {
    addEventListener(type, () => {
      if (Date.now() - told < 5000) return;
      told = Date.now();
      tell('used');
    }, { capture: true, passive: true });
  }

  addEventListener('message', async ({ source, data }) => {
    if (source !== parent) return;
    const { monaco } = window;
    // Only the colors are wanted. The checks and hints for these languages need background workers.
    for (const language of [monaco.typescript.javascriptDefaults, monaco.typescript.typescriptDefaults, monaco.css.cssDefaults, monaco.css.scssDefaults, monaco.css.lessDefaults, monaco.html.htmlDefaults]) language.setModeConfiguration({});
    monaco.json.jsonDefaults.setModeConfiguration({ tokens: true });

    const model = monaco.editor.createModel(data.text, undefined, monaco.Uri.file(`/${data.name}`)); // The name tells the language.
    const language = model.getLanguageId();
    if (language === 'plaintext') return; // The page keeps showing it as text.
    const theme = data.dark ? 'vs-dark' : 'vs';
    document.body.className = theme;
    if (data.touch) {
      // Monaco's editor isn't made for phones, but its colors work on any page.
      monaco.editor.setTheme(theme);
      const code = document.createElement('pre');
      // Monaco escapes the text. Its colors for JSON load too late for this, and those for JavaScript fit too.
      const colored = await monaco.editor.colorize(data.text, language === 'json' ? 'javascript' : language, {});
      code.innerHTML = colored.replace(/\u00a0|&#160;|&nbsp;/g, ' '); // With plain spaces, long lines break between words.
      document.body.replaceChildren(code);
    } else {
      monaco.editor.create(document.body, {
        model,
        theme,
        readOnly: true,
        domReadOnly: true,
        automaticLayout: true,
        contextmenu: false,
        links: false,
        minimap: { enabled: false },
        occurrencesHighlight: 'off',
        scrollBeyondLastLine: false,
        unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
        wordBasedSuggestions: 'off',
      });
    }
    tell('shown');
  });

  window.require.config({ paths: { vs: `${monacoAddress}vs` } });
  window.require(['vs/editor/editor.main'], () => tell('ready'));
}

const policy = `default-src 'none'; script-src 'unsafe-inline' ${MONACO}; style-src 'unsafe-inline' ${MONACO}; font-src data: ${MONACO}; worker-src blob:`;

const page = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>
  html, body { height: 100%; margin: 0; }
  .vs { background: #fff; color: #000; }
  .vs-dark { background: #1e1e1e; color: #d4d4d4; }
  pre { margin: 0; padding: 1rem; white-space: pre-wrap; overflow-wrap: anywhere; font: 0.85rem/1.55 ui-monospace, monospace; background: inherit; }
</style>
<body>
<script src="${MONACO}vs/loader.js"></script>
<script>(${inFrame})(${JSON.stringify(MONACO)})</script>`;

/**
 * A place that shows the text plainly at once, and in color when Monaco has loaded. If Monaco can't load or doesn't know
 * the language, it stays plain.
 */
export function code(name, text) {
  const plain = el('pre', { textContent: text });
  const frame = el('iframe', { className: 'loading', title: name, srcdoc: page });
  frame.setAttribute('sandbox', 'allow-scripts');
  const box = el('div', { className: 'code' }, plain, frame);
  const hear = ({ source, data }) => {
    if (!frame.isConnected) return removeEventListener('message', hear);
    if (source !== frame.contentWindow) return;
    const matches = (query) => matchMedia(query).matches;
    if (data === 'ready') frame.contentWindow.postMessage({ name, text, dark: matches('(prefers-color-scheme: dark)'), touch: matches('(pointer: coarse)') }, '*');
    if (data === 'shown') {
      frame.className = '';
      plain.remove();
    }
  };
  addEventListener('message', hear);
  return box;
}

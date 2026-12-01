// Baut die fertige Windows-App nach out/Hyperfocus-win32-x64.  Aufruf: npm run package
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { packager } = require('@electron/packager');

(async () => {
  const [appPath] = await packager({
    dir: __dirname,
    name: 'Hyperfocus',
    platform: 'win32',
    arch: 'x64',
    out: path.join(__dirname, 'out'),
    overwrite: true,
    asar: true,
    icon: path.join(__dirname, 'build', 'icon.ico'),
    extraResource: [path.join(__dirname, 'helper', 'keyblock.exe')],
    appCopyright: 'Mick Kohler',
    ignore: [/^\/out(\/|$)/, /^\/helper(\/|$)/, /^\/build(\/|$)/, /^\/test(\/|$)/, /^\/LIESMICH\.txt$/, /^\/package-win\.js$/, /^\/\.gitignore$/],
  });
  fs.copyFileSync(path.join(__dirname, 'LIESMICH.txt'), path.join(appPath, 'LIESMICH.txt'));
  console.log('Fertig:', appPath);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

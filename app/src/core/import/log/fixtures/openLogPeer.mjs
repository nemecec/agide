import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';

const { module: { openImportLog } } = await runnerImport(fileURLToPath(new URL('../index.ts', import.meta.url)));
let log;
process.on('message', root => {
  try {
    if (root === 'close') {
      log?.close();
      log = undefined;
    } else {
      log = openImportLog(root);
    }
    process.send('ok');
  } catch (error) {
    process.send(error.reason ?? String(error));
  }
});
process.send('ready');

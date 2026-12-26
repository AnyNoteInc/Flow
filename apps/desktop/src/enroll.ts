import type { Vault } from './secrets';

// Enrollment is a separate user-invoked terminal action. Never accept a key
// from a renderer, command line argument, environment variable or file.
export async function enrollApiKey(vault: Vault, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const tty = process.stdin;
  if (!tty.isTTY || !process.stdout.isTTY) throw new Error('Требуется интерактивный терминал.');
  const wasRaw = tty.isRaw;
  process.stdout.write('Введите ключ OpenAI для «Потока» (ввод скрыт, Ctrl+C для отмены)\n');
  tty.setRawMode(true);
  tty.resume();
  try {
    const key = await new Promise<string>((resolve, reject) => {
      let value = '';
      function finish(result?: string) {
        signal?.removeEventListener('abort', cancel);
        tty.off('data', receive);
        tty.off('end', cancel);
        if (result) resolve(result);
        else reject(new Error('Ввод отменён.'));
      }
      function cancel() { finish(); }
      function receive(buffer: Buffer) {
        for (const byte of buffer) {
          if (byte === 3 || byte === 4 || byte === 27) return cancel();
          if (byte === 10 || byte === 13) return finish(value);
          if (byte === 8 || byte === 127) value = value.slice(0, -1);
          else if (byte >= 33 && byte <= 126 && value.length < 1024) value += String.fromCharCode(byte);
          else return cancel();
        }
      }
      signal?.addEventListener('abort', cancel, { once: true });
      tty.on('data', receive);
      tty.once('end', cancel);
    });
    if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(key)) throw new Error('Формат ключа не распознан.');
    await vault.put('openai', key);
    process.stdout.write('Ключ сохранён в хранилище ОС. Откройте «Расширения → Codex» и нажмите «Использовать сохранённый ключ API».\n');
  } finally {
    tty.pause();
    tty.setRawMode(wasRaw);
  }
}

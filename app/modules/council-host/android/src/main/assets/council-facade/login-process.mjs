export async function waitForLogin(child, { forwardLines = false, input, timeoutMs = 10 * 60 * 1000 } = {}) {
  let buffer = '';
  const onData = chunk => {
    buffer += String(chunk);
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) child.stdin.write(line + '\n');
  };
  if (forwardLines && input) {
    input.setEncoding?.('utf8');
    input.on('data', onData);
    input.once('end', () => { if (buffer) child.stdin.write(buffer + '\n'); child.kill?.('SIGTERM'); });
  }
  const close = new Promise(resolve => child.once('close', (code, signal) => resolve(code === 0 ? 0 : code ?? (signal ? 1 : 1))));
  let timer;
  const timed = new Promise(resolve => { timer = setTimeout(() => resolve(124), timeoutMs); });
  const result = await Promise.race([close, timed]);
  clearTimeout(timer);
  if (result === 124) {
    try { child.kill('SIGKILL'); } catch { /* fall through to the process handle */ }
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* the child may already be reaped */ }
  }
  input?.off?.('data', onData);
  return result;
}

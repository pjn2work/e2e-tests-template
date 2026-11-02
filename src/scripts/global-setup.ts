import * as net from 'net';
import { BROWSER_PROXY } from '../pom/constants';

/*
 * Runs once before everything. Fails fast with a clear message when USE_PROXY=true but the proxy
 * (e.g. an SSH SOCKS tunnel to a private environment) is not reachable, instead of every test timing out.
 */

function checkTcpReachable(host: string, port: number, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Connection to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

export default async function globalSetup() {
  if (!BROWSER_PROXY) return;

  const server = BROWSER_PROXY.server;
  let host: string;
  let port: number;
  try {
    const url = new URL(server);
    host = url.hostname;
    port = url.port === '' ? 1080 : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${url.port}`);
    }
  } catch {
    throw new Error(`[global-setup] Invalid PROXY_SERVER value: "${server}"`);
  }

  console.log(`[global-setup] USE_PROXY is set — checking proxy reachability at ${host}:${port}...`);
  try {
    await checkTcpReachable(host, port);
    console.log('[global-setup] Proxy is reachable. Proceeding.');
  } catch (err) {
    throw new Error(
      `[global-setup] Proxy at ${server} is not reachable. Is the tunnel up? (e.g. ssh -D ${port} -N bastion)\n` +
      `Original error: ${(err as Error).message}`
    );
  }
}

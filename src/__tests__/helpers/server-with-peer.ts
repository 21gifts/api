/**
 * The server object Bun passes to the app, answering with one fixed transport peer.
 *
 * @param address - Address of the peer.
 * @returns The third argument of `app.request`.
 */
export function serverWithPeer(address: string): object {
  return {
    requestIP: () => ({ address, family: address.includes(':') ? 'IPv6' : 'IPv4', port: 1 }),
  };
}

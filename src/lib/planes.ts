/**
 * Baked number fields as deflated bytes. Data must never pass through a 2D
 * canvas: browsers that guard against fingerprinting add noise to what is read
 * back from one, and a single wrong bit in a height is a spike in the ground.
 */
export async function fetchInflated(url: string, expectedBytes: number): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  const bytes = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  if (bytes.length !== expectedBytes) throw new Error(`${url}: ${bytes.length} bytes, expected ${expectedBytes}`);
  return bytes;
}

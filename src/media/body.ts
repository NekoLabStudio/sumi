/** Reads a `MediaStore` object body (a stream or bytes) fully into memory. */
export async function readMediaBody(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** One server-sent event as it came: its name (`message` when unnamed), its id, and its data. */
export interface SseFrame {
  event: string;
  id: string;
  data: string;
}

/** The events of a stream opened with `fetch`, as they arrive: an EventSource can neither POST nor send an Authorization header. */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      const frame = parseFrame(buf.slice(0, sep));
      buf = buf.slice(sep + 2);
      if (frame) yield frame;
    }
  }
}

function parseFrame(raw: string): SseFrame | null {
  let event = "message";
  let id = "";
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("id:")) id = line.slice(3).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  return dataLines.length === 0 ? null : { event, id, data: dataLines.join("\n") };
}

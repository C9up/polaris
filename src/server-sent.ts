/**
 * The `data:` payloads of a server-sent event stream, lines rejoined across
 * chunks. Linear in the stream's size: a line still open is kept in pieces,
 * joined once its end arrives, and only the text just received is searched
 * for a line end. An event longer than `maxLength` characters raises
 * `tooLong()`: holding it would only feed a runaway or hostile stream.
 */
export async function* serverSentData(
	body: ReadableStream<Uint8Array>,
	maxLength: number,
	tooLong: () => Error,
): AsyncGenerator<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let pending: string[] = [];
	let data: string[] = [];
	// Characters held for the event being read: its data lines and the open line.
	let held = 0;
	const hold = (length: number): void => {
		held += length;
		if (held > maxLength) throw tooLong();
	};
	// One whole line; the event's payload when the line ends it.
	const line = (raw: string): string | undefined => {
		const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (text === "") {
			const event = data.length > 0 ? data.join("\n") : undefined;
			data = [];
			held = 0;
			return event;
		}
		if (text.startsWith("data:")) {
			data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
		} else {
			// A comment or another field: not part of the event's payload.
			held -= raw.length;
		}
		return undefined;
	};
	const read = function* (text: string): Generator<string> {
		let start = 0;
		let newline = text.indexOf("\n");
		while (newline !== -1) {
			hold(newline - start);
			pending.push(text.slice(start, newline));
			const event = line(pending.join(""));
			pending = [];
			if (event !== undefined) yield event;
			start = newline + 1;
			newline = text.indexOf("\n", start);
		}
		if (start < text.length) {
			hold(text.length - start);
			pending.push(text.slice(start));
		}
	};
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			yield* read(decoder.decode(value, { stream: true }));
		}
		yield* read(decoder.decode());
		// The stream may end without the blank line that closes its last event.
		if (pending.length > 0) line(pending.join(""));
		if (data.length > 0) yield data.join("\n");
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

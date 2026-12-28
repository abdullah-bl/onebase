/**
 * Takes what the server never asks for out of ICU's data: `bun engines/icudata.ts icudt79l.dat small.dat`.
 *
 * The file is a header, the number of parts, where each one's name and content start, the names in order, and the contents.
 */
const [from, to] = process.argv.slice(2);
const all = new Uint8Array(await Bun.file(from!).arrayBuffer());
const header = new DataView(all.buffer).getUint16(0, true);
const body = all.subarray(header), numbers = new DataView(all.buffer, header);
const count = numbers.getUint32(0, true);
const nameAt = (at: number) => new TextDecoder().decode(body.subarray(at, body.indexOf(0, at)));
const parts = Array.from({ length: count }, (_, i) => ({ name: nameAt(numbers.getUint32(4 + i * 8, true)), start: numbers.getUint32(8 + i * 8, true) }));

/** Other encodings than Unicode, writing one script in another, names of letters, look-alike letters, and preparing texts for protocols. */
const UNUSED = /\.(cnv|spp|cfu)$|\/(cnvalias|unames)\.icu$|\/translit\//;
const kept = parts.flatMap(({ name, start }, i) => (UNUSED.test(name) ? [] : [{ name: new TextEncoder().encode(name + "\0"), content: body.subarray(start, parts[i + 1]?.start ?? body.length) }]));

/** ICU reads the contents in place, so each starts where a number of any size may. */
const even = (n: number) => (n + 15) & ~15;
let names = 4 + kept.length * 8, contents = even(names + kept.reduce((sum, p) => sum + p.name.length, 0));
const out = new Uint8Array(header + kept.reduce((end, p) => even(end) + p.content.length, contents));
out.set(all.subarray(0, header));
const made = out.subarray(header), places = new DataView(out.buffer, header);
places.setUint32(0, kept.length, true);
for (const [i, { name, content }] of kept.entries()) {
  places.setUint32(4 + i * 8, names, true), places.setUint32(8 + i * 8, contents, true);
  made.set(name, names), made.set(content, contents);
  names += name.length, contents = even(contents + content.length);
}
await Bun.write(to!, out);
console.log(`${from}: kept ${kept.length} of ${count} parts, ${(out.length / 1e6).toFixed(1)} of ${(all.length / 1e6).toFixed(1)} MB.`);

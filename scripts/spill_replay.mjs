// Isolated subprocess. Import the frozen extension without writing any replayed output.
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { createInterface } from "node:readline";

const revision = "eb8c0e53e5b16ee26cfc2d301f71c81f8d28a9f0";
const source = execFileSync("git", ["show", revision + ":extensions/output-spill.ts"], {
	cwd: import.meta.dirname, encoding: "utf8",
});
const js = stripTypeScriptTypes(source + "\nexport {sliceUtf8Head, sliceUtf8Tail};");
const spill = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
fs.mkdirSync = fs.writeFileSync = () => {};
syncBuiltinESMExports();
Math.random = () => 0.123456;
for await (const row of createInterface({ input: process.stdin })) {
	const [id, text, isError, path] = JSON.parse(row);
	function summary(middleErrorBytes) {
		const r = spill.spillTextIfLarge(text, id, { isError, spillDir: "/tmp/pi-output-spill", middleErrorBytes });
		return path ? r.summary.replaceAll(r.spillPath, () => path) : r.summary;
	}
	const head = spill.sliceUtf8Head(text, 2048);
	const tail = spill.sliceUtf8Tail(text, 2048);
	const snippets = spill.extractMiddleErrorSnippets(text, head, tail, undefined, !isError);
	console.log(JSON.stringify([summary(0), summary(undefined), head, tail, snippets?.block || ""]));
}

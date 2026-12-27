// The Node-run inspector's isolated evaluator: a successful expression comes back as its result
// (not undefined), and a promise the expression leaves behind that rejects is reported as that
// rejection rather than as a successful empty object. Each check runs the real child program.
//   npm test

import { evaluateConsole } from "../compiler/console-isolated.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

/** A snapshot with no nodes: these expressions only use the context's own values. */
const SNAPSHOT = JSON.stringify({ nodes: [], title: "console" });

interface Evaluated {
  answer?: { result?: { type?: unknown; value?: unknown; description?: unknown }; exception?: unknown };
  logs?: { level?: unknown; text?: unknown }[];
}

function evaluate(expression: string): Evaluated {
  return JSON.parse(evaluateConsole(SNAPSHOT, expression)) as Evaluated;
}

{
  const sum = evaluate("1 + 2");
  ok("a successful expression returns its value",
    sum.answer?.result?.type === "number" && sum.answer?.result?.value === 3, JSON.stringify(sum.answer));
  const text = evaluate('"hi".toUpperCase()');
  ok("a string expression returns its value", text.answer?.result?.value === "HI", JSON.stringify(text.answer));
  const object = evaluate("({ a: 1 })");
  ok("an object expression returns its value", JSON.stringify(object.answer?.result?.value) === '{"a":1}',
    JSON.stringify(object.answer));
}

{
  const rejected = evaluate('Promise.reject(new Error("nope"))');
  ok("a rejected promise is reported as that rejection", rejected.answer?.exception === "nope",
    JSON.stringify(rejected.answer));
  ok("a rejected promise is not reported as a successful object", rejected.answer?.result === undefined,
    JSON.stringify(rejected.answer));
  const rejectedString = evaluate("Promise.reject(new TypeError('bad type'))");
  ok("a rejected promise's reason keeps its message", rejectedString.answer?.exception === "bad type",
    JSON.stringify(rejectedString.answer));
}

{
  const thrown = evaluate('(() => { throw new Error("boom"); })()');
  ok("a thrown exception is still reported", thrown.answer?.exception === "boom", JSON.stringify(thrown.answer));
  const logs = evaluate('console.log("a", 1); 7');
  ok("logs come back with the result",
    logs.answer?.result?.value === 7 && logs.logs?.length === 1 &&
    logs.logs[0].level === "log" && logs.logs[0].text === "a 1", JSON.stringify(logs));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

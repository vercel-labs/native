// The testharness API a WPT page calls, run as the page's classic script runs it: the helpers it
// relies on have to take the shapes WPT's own testharness.js takes, and a step a page registers
// without a function has to finish its test instead of throwing. The file is loaded in a context of
// its own, so its globals stay its own and the checks below read the tests it makes.
//   npm test

import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const SOURCE = readFileSync(new URL("../compiler/testharness.js", import.meta.url), "utf8");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Runs `fn`, reporting whether it threw and the error it threw. */
function attempt(fn: () => void): { threw: boolean; error: string } {
  try {
    fn();
    return { threw: false, error: "" };
  } catch (e) {
    return { threw: true, error: String(e) };
  }
}

const listeners: { type: string; fn: () => void }[] = [];
const windowObject: Record<string, any> = {
  addEventListener(type: string, fn: () => void) {
    listeners.push({ type, fn });
  },
};
const context = createContext({
  window: windowObject,
  document: { title: "page" },
  setTimeout,
  clearTimeout,
  console,
});
runInContext(SOURCE, context);
const harness = context as unknown as Record<string, any>;

check("the harness takes its load listener", listeners.length === 1 && listeners[0].type === "load");

/** A fresh test, so a failure in one check leaves the next one's status alone. */
const make = (name: string): Record<string, any> => harness.async_test(name);
/** Runs an assertion as a step of `t`, the way a page's test body runs one. */
const step = (t: Record<string, any>, fn: () => void): void => { harness.__hRun(t, fn); };

// async_test's forms: a function with a name and properties, a name alone, a name and properties,
// a name in the second slot, and nothing at all.
const functionForm = harness.async_test(function namedFn() {}, "fn form", { timeout: 100 });
check("async_test takes a function, a name and properties", functionForm.name === "fn form", functionForm.name);
const nameOnly = harness.async_test("just a name");
check("async_test takes a name alone", nameOnly.name === "just a name", nameOnly.name);
const nameAndProps = harness.async_test("named with properties", { timeout: 100 });
check("async_test takes a name and properties", nameAndProps.name === "named with properties", nameAndProps.name);
const secondSlot = harness.async_test(undefined, "second slot");
check("async_test takes a name in the second slot", secondSlot.name === "second slot", secondSlot.name);
const noArgs = harness.async_test();
check("async_test takes no arguments", noArgs.name === "async_test", noArgs.name);

// A step registered with no function runs nothing, and the ones that finish a test finish it.
const bareDone = make("bare step_func_done");
const doneHandler = bareDone.step_func_done();
const doneCall = attempt(() => doneHandler());
check("step_func_done() with no function does not throw", !doneCall.threw, doneCall.error);
check("step_func_done() with no function finishes the test", bareDone._finished === true && bareDone.status === 0,
  `${bareDone._finished}, ${bareDone.status}`);
const bareStep = make("bare step_func");
const stepHandler = bareStep.step_func();
check("step_func() with no function does not throw", !attempt(() => stepHandler()).threw);
const globalStep = harness.step_func();
check("the global step_func() with no function does not throw", !attempt(() => globalStep()).threw);

// A callable without Function.prototype.call, as scriptc can compile one, still runs.
const callTest = make("callable without call");
let seen: unknown = null;
const noCall: any = (arg: unknown) => { seen = arg; };
noCall.call = undefined;
harness.__hRun(callTest, noCall);
check("a callable without call runs with the test", seen === callTest);
let argument: unknown = null;
const noCallNoApply: any = (arg: unknown) => { argument = arg; };
noCallNoApply.call = undefined;
noCallNoApply.apply = undefined;
harness.__hRun(make("callable without call or apply"), noCallNoApply, ["event"]);
check("a callable without call or apply gets the listener's arguments", argument === "event", String(argument));
const listenerTest = make("step function arguments");
const listener = listenerTest.step_func(function (this: any, event: any) { seen = event; });
harness.__hRun(listenerTest, listener, ["the event"]);
check("a step function gets the listener's arguments", seen === "the event", String(seen));

// assert_array_approx_equals: within epsilon on every element, and a length or a value that differs.
const approx = make("array approx");
step(approx, () => harness.assert_array_approx_equals([1, 2.0001], [1, 2], 0.001));
check("assert_array_approx_equals passes within epsilon", approx.status === 0, approx.message);
const approxValue = make("array approx value");
step(approxValue, () => harness.assert_array_approx_equals([1, 3], [1, 2], 0.5));
check("assert_array_approx_equals fails a value off by more than epsilon", approxValue.status === 1 &&
  approxValue.message.indexOf("assert_array_approx_equals") === 0, approxValue.message);
const approxLength = make("array approx length");
step(approxLength, () => harness.assert_array_approx_equals([1], [1, 2], 0.5));
check("assert_array_approx_equals fails different lengths", approxLength.status === 1, approxLength.message);

// assert_inherits: a property of the prototype chain passes; an own property and a missing one fail.
const inherited = Object.create({ inheritedValue: 1 });
const inheritsTest = make("inherits");
step(inheritsTest, () => harness.assert_inherits(inherited, "inheritedValue"));
check("assert_inherits passes an inherited property", inheritsTest.status === 0, inheritsTest.message);
const ownTest = make("inherits own");
step(ownTest, () => harness.assert_inherits({ own: 1 }, "own"));
check("assert_inherits fails an own property", ownTest.status === 1, ownTest.message);
const missingTest = make("inherits missing");
step(missingTest, () => harness.assert_inherits(inherited, "absent"));
check("assert_inherits fails a missing property", missingTest.status === 1, missingTest.message);
// A primitive has no prototype chain: the assertion fails where `"toFixed" in 42` would throw.
const primitiveTest = make("inherits primitive");
step(primitiveTest, () => harness.assert_inherits(42, "toFixed"));
check("assert_inherits fails a primitive rather than throwing", primitiveTest.status === 1 &&
  primitiveTest.message.indexOf("assert_inherits") === 0, primitiveTest.message);
const undefinedValues = make("array approx undefined");
step(undefinedValues, () => harness.assert_array_approx_equals(undefined, [1], 0.1));
check("assert_array_approx_equals fails undefined rather than throwing", undefinedValues.status === 1 &&
  undefinedValues.message.indexOf("assert_array_approx_equals") === 0, undefinedValues.message);

// assert_any: one of the expected values has to match, and a trial that fails marks nothing.
const anyPass = make("any pass");
step(anyPass, () => harness.assert_any(harness.assert_equals, 5, [3, 5, 7]));
check("assert_any passes when a later value matches", anyPass.status === 0, anyPass.message);
step(anyPass, () => harness.assert_equals(1, 2));
check("assert_any leaves the test able to fail afterwards", anyPass.status === 1 &&
  anyPass.message.indexOf("assert_equals") === 0, anyPass.message);
const anyFail = make("any fail");
step(anyFail, () => harness.assert_any(harness.assert_equals, 5, [3, 7]));
check("assert_any fails when no value matches", anyFail.status === 1 &&
  anyFail.message.indexOf("assert_any") === 0, anyFail.message);
// The arguments after the expected list go to every trial, as assert_any(assert_approx_equals, v,
// [a, b], epsilon, message) passes them.
const anyExtra = make("any extra arguments");
step(anyExtra, () => harness.assert_any(harness.assert_approx_equals, 1.001, [1, 2], 0.01, "within epsilon"));
check("assert_any passes its extra arguments to each trial", anyExtra.status === 0, anyExtra.message);
const anyExtraFail = make("any extra arguments fail");
step(anyExtraFail, () => harness.assert_any(harness.assert_approx_equals, 1.5, [1, 2], 0.01, "within epsilon"));
check("assert_any applies its extra arguments to the failure", anyExtraFail.status === 1 &&
  anyExtraFail.message.indexOf("assert_any: within epsilon") === 0, anyExtraFail.message);

// on_event: the listener goes on the object for its event, in the bubbling phase.
let attached: unknown[] = [];
const target = { addEventListener: (type: string, fn: () => void, capture: boolean) => { attached = [type, fn, capture]; } };
const handler = () => {};
harness.on_event(target, "click", handler);
check("on_event attaches the listener", attached.length === 3 && attached[0] === "click" && attached[1] === handler &&
  attached[2] === false, JSON.stringify(attached));

// subsetTestByKey: the call runs the test it was given and hands its result back.
const subset = harness.subsetTestByKey("key", harness.async_test, "subset name");
check("subsetTestByKey runs the test it was given", subset !== null && subset.name === "subset name",
  subset === null ? "null" : String(subset.name));
check("subsetTestByKey with no function is null", harness.subsetTestByKey("key", undefined) === null);

// A page that declares one test for the whole document asserts without a step: the assertion belongs
// to that test, as WPT's harness has it, and assert_any leaves it able to report.
harness.setup({ single_test: true });
const implicit = harness.__hImplicitTest;
check("setup({ single_test: true }) makes the page's test", implicit !== null && implicit !== undefined);
harness.__hCurrent = null;
const implicitPass = attempt(() => harness.assert_any(harness.assert_equals, 5, [3, 5]));
check("assert_any outside a step marks the page's test", !implicitPass.threw && implicit.status === 0,
  implicitPass.threw ? implicitPass.error : implicit.message);
const implicitFail = attempt(() => harness.assert_any(harness.assert_equals, 5, [3, 7]));
check("assert_any outside a step fails the page's test", !implicitFail.threw && implicit.status === 1 &&
  implicit.message.indexOf("assert_any") === 0, implicitFail.threw ? implicitFail.error : implicit.message);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

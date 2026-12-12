// Reporting an exception a page's event listener threw. The DOM Standard's dispatch reports the
// exception and goes on with the next listener (inner invoke's "report the exception" step), so an
// event still reaches every listener it should. Reporting it is HTML's "report an exception": an
// error event at the window, which is what window.onerror and addEventListener("error") hear, and
// the console when no listener cancels it. The DOM module can't import the window module, which
// imports the DOM, so the window installs this at startup.

/** Reports a value an event listener threw, as the page's uncaught exception. */
export let reportExceptionHook: (value: unknown) => void = () => {};

export function setReportExceptionHook(fn: (value: unknown) => void): void {
  reportExceptionHook = fn;
}

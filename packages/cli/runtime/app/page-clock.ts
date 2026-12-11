// The page counter the settling clock reads: the runner mounts one page after another in a single
// process, and each page's animation clock starts at zero, so a clock reader has to know which
// page a frame belongs to.

let page = 0;

/** The number of the page currently mounted, from 0. */
export function currentPage(): number {
  return page;
}

/** Records that a new page is being mounted. */
export function nextPage(): void {
  page++;
}

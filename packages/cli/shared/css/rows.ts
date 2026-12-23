// A table of number rows, looked up by id. Values that need more than a number and a unit (a
// max() expression, a clip rectangle) store the row's id with a dedicated unit, and the same
// row ids come out of the build and out of a runtime parse.
//
// The rows live in a Map rather than an array of arrays: scriptc treats an array held by a
// module-level object as immutable static data, so a table that grows is a map.

/**
 * A table that hands out an id for each distinct value it is given and keeps it for the life of
 * the process: the row tables here and the animation names. A compile whose results must leave no
 * trace in them (an SVG image a page sets at run time, which may be refused or dropped later) marks
 * every such table first and rolls them back after: the ids it handed out are taken back, so a
 * page that sets a stream of pictures grows none of the tables its styles share.
 */
export interface InternTable {
  /** How many ids the table has handed out. */
  size(): number;
  /** Takes back every id from `size` on. */
  truncate(size: number): void;
}

// A Set rather than an array: scriptc treats an array held at module level as static data.
const internTables: Set<InternTable> = new Set();

/** Adds a table to the ones markInternTables and rollbackInternTables cover. */
export function registerInternTable(table: InternTable): void {
  internTables.add(table);
}

/** How far every intern table has got, for rollbackInternTables. */
export function markInternTables(): Map<InternTable, number> {
  const mark: Map<InternTable, number> = new Map();
  for (const table of internTables) mark.set(table, table.size());
  return mark;
}

/** Takes back every id the intern tables handed out since `mark`. */
export function rollbackInternTables(mark: Map<InternTable, number>): void {
  for (const [table, size] of mark) table.truncate(size);
}

export class RowTable implements InternTable {
  private rows: Map<number, number[]> = new Map();
  private ids: Map<string, number> = new Map();
  private next: number = 0;

  constructor() {
    registerInternTable(this);
  }

  size(): number {
    return this.next;
  }

  truncate(size: number): void {
    for (let id = size; id < this.next; id++) {
      const row = this.rows.get(id);
      if (row !== undefined) this.ids.delete(row.join(","));
      this.rows.delete(id);
    }
    if (size < this.next) this.next = size;
  }

  /** Adds a row, sharing the id of an identical one; the id is the row's place in the table. */
  register(row: readonly number[]): number {
    const key = row.join(",");
    const hit = this.ids.get(key);
    if (hit !== undefined) return hit;
    const id = this.next++;
    this.put(id, row, key);
    return id;
  }

  /** Takes the rows the build emitted, whose ids are their indexes; later rows append to them. */
  load(rows: readonly (readonly number[])[]): void {
    this.rows = new Map();
    this.ids = new Map();
    for (let i = 0; i < rows.length; i++) this.put(i, rows[i], rows[i].join(","));
    this.next = rows.length;
  }

  row(id: number): readonly number[] | null {
    const row = this.rows.get(id);
    return row === undefined ? null : row;
  }

  /** Every row, in id order; the build emits this and the runtime reads back in `load`. */
  all(): number[][] {
    const out: number[][] = [];
    for (let id = 0; id < this.next; id++) {
      const row = this.rows.get(id);
      if (row !== undefined) out.push(row);
    }
    return out;
  }

  private put(id: number, row: readonly number[], key: string): void {
    const copy: number[] = [];
    for (const n of row) copy.push(n);
    this.rows.set(id, copy);
    this.ids.set(key, id);
  }
}

type Doc = Record<string, unknown> & { _id: string; _creationTime: number };
type Bound = { field: string; op: "eq" | "gt" | "gte"; value: string | number };

function compare(left: unknown, right: unknown) {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return (left as string | number) < (right as string | number) ? -1 : 1;
}

/** -1 before the index range, 0 inside it, 1 after it. */
function side(doc: Doc, bounds: Bound[]) {
  for (const { field, op, value } of bounds) {
    const order = compare(doc[field], value);
    if (op === "eq" && order !== 0) return order;
    if (order < 0 || (op === "gt" && order === 0)) return -1;
  }
  return 0;
}

function firstIndex(docs: Doc[], test: (doc: Doc) => boolean) {
  let low = 0;
  let high = docs.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (test(docs[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** In-memory Convex tables that count every document a query scans. */
export class FakeConvexDb {
  docsRead = 0;
  private clock = 0;
  private readonly tables = new Map<string, Doc[]>();
  private readonly byId = new Map<string, Doc>();
  private readonly sorted = new Map<string, Doc[]>();

  insert = async (table: string, value: Record<string, unknown>) => this.insertMany(table, [value])[0];

  insertMany(table: string, values: Record<string, unknown>[]) {
    const rows = this.tables.get(table) ?? [];
    this.tables.set(table, rows);
    this.sorted.clear();
    return values.map((value) => {
      const _creationTime = ++this.clock;
      // Ids do not sort in creation order, as in Convex.
      const _id = `${table}|${(_creationTime * 7919) % 100_003}|${_creationTime}`;
      const doc = { ...value, _id, _creationTime };
      rows.push(doc);
      this.byId.set(_id, doc);
      return _id;
    });
  }

  patch = async (id: string, value: Record<string, unknown>) => {
    const doc = this.byId.get(id);
    if (!doc) throw new Error(`Missing document ${id}`);
    Object.assign(doc, value);
    this.sorted.clear();
  };

  get = async (id: string) => {
    const doc = this.byId.get(id) ?? null;
    if (doc) this.docsRead += 1;
    return doc;
  };

  rows(table: string) {
    return this.tables.get(table) ?? [];
  }

  query = (table: string) => this.cursor(table, [], [], false);

  private cursor(table: string, fields: string[], bounds: Bound[], descending: boolean) {
    const scan = function* (this: FakeConvexDb) {
      const docs = this.index(table, fields);
      const matches = docs.slice(
        firstIndex(docs, (doc) => side(doc, bounds) >= 0),
        firstIndex(docs, (doc) => side(doc, bounds) > 0)
      );
      for (const doc of descending ? matches.reverse() : matches) {
        this.docsRead += 1;
        yield doc;
      }
    }.bind(this);

    const take = async (limit: number) => {
      const docs: Doc[] = [];
      if (limit === 0) return docs;
      for (const doc of scan()) {
        docs.push(doc);
        if (docs.length === limit) break;
      }
      return docs;
    };

    return {
      withIndex: (name: string, build: (q: unknown) => unknown) => {
        const next: Bound[] = [];
        const add = (op: Bound["op"]) => (field: string, value: string | number) => {
          next.push({ field, op, value });
          return builder;
        };
        const builder = { eq: add("eq"), gt: add("gt"), gte: add("gte") };
        build(builder);
        return this.cursor(table, name.replace("by_", "").split("_"), next, descending);
      },
      order: (direction: "asc" | "desc") => this.cursor(table, fields, bounds, direction === "desc"),
      collect: () => take(Infinity),
      take,
      first: async () => (await take(1))[0] ?? null,
      unique: async () => {
        const docs = await take(2);
        if (docs.length > 1) throw new Error("unique() query returned more than one result");
        return docs[0] ?? null;
      },
      async *[Symbol.asyncIterator]() {
        yield* scan();
      },
    };
  }

  private index(table: string, fields: string[]) {
    const key = `${table}:${fields.join()}`;
    let docs = this.sorted.get(key);
    if (!docs) {
      docs = [...this.rows(table)].sort((left, right) => {
        for (const field of fields) {
          const order = compare(left[field], right[field]);
          if (order !== 0) return order;
        }
        return left._creationTime - right._creationTime;
      });
      this.sorted.set(key, docs);
    }
    return docs;
  }
}

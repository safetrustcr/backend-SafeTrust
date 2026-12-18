/**
 * Structural mirror of mppx's `Store` contract (mppx 0.6.x, `dist/Store.d.ts`).
 *
 * Declared locally so this package has no runtime dependency on the MPP SDK —
 * only PostgreSQL. `tests/compat.type-test.ts` asserts these types are mutually
 * assignable with `Store.AtomicStore` from `mppx`, so drift is caught at
 * compile time rather than at the call site in the MPP service.
 */

export type StoreItemMap = Record<string, unknown>;

/**
 * Outcome of an atomic read-modify-write callback.
 *
 * - `noop`   leave the stored value unchanged
 * - `set`    write `value` for the key
 * - `delete` remove the key
 *
 * Every variant carries a `result` forwarded to the `update()` caller.
 */
export type Change<value, result> =
  | { op: 'noop'; result: result }
  | { op: 'set'; value: value; result: result }
  | { op: 'delete'; result: result };

/**
 * Atomic read-modify-write for a single key.
 *
 * `fn` receives the current value (or `null`) and must be synchronous, pure and
 * free of side effects: implementations may re-run it when a transaction has to
 * be retried.
 */
export type Update<itemMap extends StoreItemMap = StoreItemMap> = <
  key extends keyof itemMap & string,
  result,
>(
  key: key,
  fn: (current: itemMap[key] | null) => Change<itemMap[key], result>,
) => Promise<result>;

export type StoreActions<itemMap extends StoreItemMap = StoreItemMap> = {
  get: <key extends keyof itemMap & string>(
    key: key,
  ) => Promise<itemMap[key] | null>;
  put: <key extends keyof itemMap & string>(
    key: key,
    value: itemMap[key],
  ) => Promise<void>;
  delete: <key extends keyof itemMap & string>(key: key) => Promise<void>;
};

export type AtomicActions<itemMap extends StoreItemMap = StoreItemMap> = {
  update: Update<itemMap>;
};

export type Store<
  itemMap extends StoreItemMap = StoreItemMap,
  extended extends Record<string, unknown> | undefined = undefined,
> = StoreActions<itemMap> &
  (extended extends Record<string, unknown> ? extended : unknown);

/** A {@link Store} that is guaranteed to provide atomic `update`. */
export type AtomicStore<itemMap extends StoreItemMap = StoreItemMap> = Store<
  itemMap,
  AtomicActions<itemMap>
>;
